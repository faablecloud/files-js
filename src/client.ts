/**
 * Uploads from a browser, the shape of `@vercel/blob/client`. The browser
 * never sees the store token: it asks your server (`handleUploadUrl`, a route
 * that calls `handleUpload`) for a token that uploads this one file, once,
 * and sends the file straight to Faable Files with it.
 */
import {
  type Access,
  type FileInfo,
  FilesError,
  type Wire,
  contentTypeOf,
  fromWire
} from './common.js'

export { FilesError }
export type { Access, FileInfo }

export type UploadBody = Blob | ArrayBuffer | ArrayBufferView | string

export type UploadOptions = {
  /** What you ask for; your server's `onBeforeGenerateToken` decides. */
  access: Access
  /** Your route that calls `handleUpload`. */
  handleUploadUrl: string
  /** Default: from the extension, or the Blob's (File's) own type. */
  contentType?: string
  /** Sent to `onBeforeGenerateToken` as it is. */
  clientPayload?: string
  /** Headers for the call to `handleUploadUrl` (your own auth, say). */
  headers?: Record<string, string>
  fetch?: typeof fetch
  signal?: AbortSignal
}

const fail = async (res: Response, fallback: string): Promise<never> => {
  let e: { error?: string; message?: string } = {}
  try {
    e = await res.json()
  } catch {
    // not JSON
  }
  throw new FilesError(
    e.error ?? fallback,
    e.message ?? e.error ?? `HTTP ${res.status}`,
    res.status
  )
}

export const upload = async (
  pathname: string,
  body: UploadBody,
  o: UploadOptions
): Promise<FileInfo> => {
  if (!o?.handleUploadUrl) {
    throw new FilesError(
      'invalid_request',
      'upload: handleUploadUrl is required'
    )
  }
  const doFetch = o.fetch ?? globalThis.fetch
  const contentType =
    o.contentType ??
    (typeof Blob !== 'undefined' && body instanceof Blob && body.type
      ? body.type
      : contentTypeOf(pathname, body))

  const asked = await doFetch(o.handleUploadUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...o.headers },
    body: JSON.stringify({
      type: 'files.generate-upload-token',
      payload: {
        pathname,
        access: o.access,
        contentType,
        clientPayload: o.clientPayload ?? null
      }
    }),
    signal: o.signal
  })
  if (!asked.ok) await fail(asked, 'upload_refused')
  const t = (await asked.json()) as { uploadToken?: string; uploadUrl?: string }
  if (!t.uploadToken || !t.uploadUrl) {
    throw new FilesError(
      'upload_refused',
      `${o.handleUploadUrl} did not answer with an upload token`
    )
  }

  let res: Response
  try {
    res = await doFetch(t.uploadUrl, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${t.uploadToken}`,
        'content-type': contentType
      },
      body: body as BodyInit,
      signal: o.signal
    })
  } catch (err) {
    if (o.signal?.aborted) throw err
    throw new FilesError(
      'network_error',
      `Faable Files could not be reached: ${(err as Error).message}`,
      undefined,
      { cause: err }
    )
  }
  if (!res.ok) await fail(res, 'invalid_request')
  return fromWire((await res.json()) as Wire)
}
