import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  type Access,
  type FileInfo,
  FilesError,
  type Options,
  type UploadTokenOptions,
  type Wire,
  createFilesClient,
  env,
  fromWire
} from './files.js'

/**
 * The server's half of an upload from a browser, the shape of
 * `@vercel/blob/client`'s `handleUpload`: one route of your app answers both
 * the browser asking for an upload token and Faable Files saying the file is
 * stored.
 */

/** What `@faable/files/client` sends to your route. */
export type GenerateUploadTokenEvent = {
  type: 'files.generate-upload-token'
  payload: {
    pathname: string
    access?: Access
    contentType?: string
    clientPayload?: string | null
  }
}

/** What Faable Files sends to your route once the file is stored. */
export type UploadCompletedEvent = {
  type: 'upload.completed'
  sent_at: string
  payload: { blob: Wire; token_payload: string | null }
}

export type HandleUploadBody = GenerateUploadTokenEvent | UploadCompletedEvent

type HeaderBag =
  Headers | Record<string, string | string[] | undefined> | undefined

export type HandleUploadOptions = Options & {
  /** The parsed JSON body of the request, or its text. */
  body: HandleUploadBody | string
  /**
   * The request: a web `Request`, or anything with `url` and `headers` (an
   * Express or Node request). Its headers carry the callback's signature,
   * and an absolute `url` (a web Request) is the default callback URL.
   */
  request?: { url?: string; headers: HeaderBag }
  /**
   * Decides whether the browser may upload `pathname`, and how. Throw to
   * refuse. Whatever it leaves out takes the defaults of
   * {@link UploadTokenOptions}.
   */
  onBeforeGenerateToken: (
    pathname: string,
    clientPayload: string | null
  ) => Promise<
    Omit<UploadTokenOptions, keyof Options> & { tokenPayload?: string }
  >
  /**
   * Called when Faable Files says the file is stored: needs a callback URL
   * Faable Files can reach (https, public). Not called in local development.
   */
  onUploadCompleted?: (event: {
    blob: FileInfo
    tokenPayload: string | null
  }) => Promise<void>
}

export type HandleUploadResult =
  | {
      type: 'files.generate-upload-token'
      uploadToken: string
      uploadUrl: string
      pathname: string
      expiresAt: string
    }
  | { type: 'upload.completed'; response: 'ok' }

// A callback older than this is a replay: Faable Files retries within ~20 s.
const MAX_CALLBACK_AGE_MS = 5 * 60_000

const header = (h: HeaderBag, name: string): string | undefined => {
  if (!h) return undefined
  if (typeof (h as Headers).get === 'function') {
    return (h as Headers).get(name) ?? undefined
  }
  const v = (h as Record<string, string | string[] | undefined>)[name]
  return Array.isArray(v) ? v[0] : v
}

/** Faable Files signs with the sha256 (hex) of the store token. */
export const verifyCallback = (
  token: string,
  rawBody: string,
  signature: string | undefined
): boolean => {
  if (!signature?.startsWith('sha256=')) return false
  const key = createHash('sha256').update(token).digest('hex')
  const want = createHmac('sha256', key).update(rawBody).digest()
  const got = Buffer.from(signature.slice(7), 'hex')
  return got.length === want.length && timingSafeEqual(got, want)
}

const publicHttps = (url: string | undefined): string | undefined => {
  if (!url) return undefined
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return undefined
    if (/^(localhost|127\.|\[::1\])/.test(u.host)) return undefined
    return u.toString()
  } catch {
    return undefined
  }
}

export const handleUpload = async (
  o: HandleUploadOptions
): Promise<HandleUploadResult> => {
  const raw = typeof o.body === 'string' ? o.body : JSON.stringify(o.body)
  let event: HandleUploadBody
  try {
    event = typeof o.body === 'string' ? JSON.parse(o.body) : o.body
  } catch {
    throw new FilesError(
      'invalid_request',
      'handleUpload: the body is not JSON'
    )
  }
  const {
    body: _b,
    request,
    onBeforeGenerateToken,
    onUploadCompleted,
    ...rest
  } = o
  const client = createFilesClient(rest)

  if (event?.type === 'files.generate-upload-token') {
    const { pathname, access, clientPayload } = event.payload ?? {}
    if (typeof pathname !== 'string' || !pathname) {
      throw new FilesError('invalid_request', 'handleUpload: no pathname')
    }
    const decided = await onBeforeGenerateToken(pathname, clientPayload ?? null)
    // Without onUploadCompleted nobody needs to hear of the upload.
    const callbackUrl = onUploadCompleted
      ? publicHttps(decided.callbackUrl ?? request?.url)
      : undefined
    const t = await client.createUploadToken(pathname, {
      ...rest,
      ...decided,
      access: decided.access ?? access,
      callbackUrl
    })
    return {
      type: 'files.generate-upload-token',
      uploadToken: t.token,
      uploadUrl: t.uploadUrl,
      pathname: t.pathname,
      expiresAt: t.expiresAt.toISOString()
    }
  }

  if (event?.type === 'upload.completed') {
    const token = rest.token ?? env('FAABLE_FILES_TOKEN')
    if (!token) {
      throw new FilesError(
        'invalid_token',
        'No token: set FAABLE_FILES_TOKEN or pass { token }'
      )
    }
    const sig = header(request?.headers, 'x-faable-signature')
    if (!verifyCallback(token, raw, sig)) {
      throw new FilesError('invalid_signature', 'Not signed by Faable Files')
    }
    const age = Date.now() - Date.parse(event.sent_at)
    if (!(age < MAX_CALLBACK_AGE_MS)) {
      throw new FilesError('invalid_signature', 'A callback too old to trust')
    }
    await onUploadCompleted?.({
      blob: fromWire(event.payload.blob),
      tokenPayload: event.payload.token_payload
    })
    return { type: 'upload.completed', response: 'ok' }
  }

  throw new FilesError('invalid_request', 'handleUpload: unknown event')
}
