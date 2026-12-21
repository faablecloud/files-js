/**
 * Faable Files from a server: the shape of `@vercel/blob`, so that moving
 * from there is changing the import. Every call takes the store's token
 * from `FAABLE_FILES_TOKEN`, or from `{ token }`.
 */
import {
  type Access,
  type FileInfo,
  FilesError,
  type PutBody,
  type Wire,
  contentTypeOf,
  fromWire
} from './common.js'

export { FilesError, contentTypeOf, fromWire }
export type { Access, FileInfo, PutBody, Wire }

export type Options = {
  /** The store's token. Default: `process.env.FAABLE_FILES_TOKEN`. */
  token?: string
  /** Default: `process.env.FAABLE_FILES_URL`, or https://files.faable.com. */
  baseUrl?: string
  fetch?: typeof fetch
  signal?: AbortSignal
}

export type PutOptions = Options & {
  /** Required, as in `@vercel/blob`: a public file is served to anyone. */
  access: Access
  /** Default: from the extension, a Blob's own type, or octet-stream. */
  contentType?: string
  /**
   * Adds 16 random characters before the extension, so that no URL can be
   * guessed or taken. Default: true.
   */
  addRandomSuffix?: boolean
  /** Replace a file at the same pathname. Default: false (409). */
  allowOverwrite?: boolean
  /** How long browsers and the CDN keep a public file. Default: 30 days. */
  cacheControlMaxAge?: number
}

export type UploadTokenOptions = Options & {
  /** Default: `'private'`. */
  access?: Access
  /** Bytes. Default and most: 25 MB. */
  maximumSizeInBytes?: number
  /** `image/webp` or `image/*`. Default: any type. */
  allowedContentTypes?: string[]
  /** When the token stops working, in ms since the epoch. Default: 10 min. */
  validUntil?: number
  addRandomSuffix?: boolean
  allowOverwrite?: boolean
  cacheControlMaxAge?: number
  /** Where Faable Files POSTs once the file is stored. https only. */
  callbackUrl?: string
  /** Handed back to the callback as it was given. Up to 1 KB. */
  tokenPayload?: string
}

export type UploadToken = {
  /** For the browser: it PUTs one file with it, once. */
  token: string
  /** Where the browser PUTs the file. */
  uploadUrl: string
  pathname: string
  expiresAt: Date
}

export type ListOptions = Options & {
  prefix?: string
  /** At most 1000, the default. */
  limit?: number
  cursor?: string
}

export type ListResult = {
  blobs: FileInfo[]
  /** Pass it back for the next page; absent on the last one. */
  cursor?: string
  hasMore: boolean
}

const DEFAULT_URL = 'https://files.faable.com'
const TOKEN_RE = /^fft_([0-9a-f]{24})_[\w-]{43}$/
const MAX_DELETE = 100

export const env = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.[name]

const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/')

/**
 * A file's pathname, from itself or from one of its URLs: the public one
 * (`https://<store>.files.faable.link/<pathname>`) or a signed one.
 */
export const pathnameOf = (target: string): string => {
  if (!/^https?:\/\//i.test(target)) return target
  const path = new URL(target).pathname.replace(
    /^\/v1\/o\/store_[0-9a-f]{24}\//,
    '/'
  )
  return path.slice(1).split('/').map(decodeURIComponent).join('/')
}

const isStream = (b: PutBody): boolean =>
  typeof b === 'object' &&
  b !== null &&
  !(b instanceof ArrayBuffer) &&
  !ArrayBuffer.isView(b) &&
  !(typeof Blob !== 'undefined' && b instanceof Blob)

const toFetchBody = (b: PutBody): BodyInit => {
  if (!isStream(b)) return b as BodyInit
  if (typeof (b as ReadableStream).getReader === 'function') {
    return b as ReadableStream
  }
  // A Node stream: read as it is sent, never held whole.
  const it = (b as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const { value, done } = await it.next()
      if (done) return c.close()
      c.enqueue(
        typeof value === 'string' ? new TextEncoder().encode(value) : value
      )
    },
    async cancel(reason) {
      await it.return?.(reason)
    }
  })
}

/** The calls of one store. The top-level functions are this with defaults. */
export const createFilesClient = (options: Options = {}) => {
  const resolve = (o: Options) => {
    const token = o.token ?? options.token ?? env('FAABLE_FILES_TOKEN')
    if (!token) {
      throw new FilesError(
        'invalid_token',
        'No token: set FAABLE_FILES_TOKEN or pass { token }'
      )
    }
    const m = TOKEN_RE.exec(token)
    if (!m) {
      throw new FilesError('invalid_token', 'Not a Faable Files token (fft_…)')
    }
    const base = (
      o.baseUrl ??
      options.baseUrl ??
      env('FAABLE_FILES_URL') ??
      DEFAULT_URL
    ).replace(/\/+$/, '')
    return {
      token,
      root: `${base}/v1/stores/store_${m[1]}`,
      fetch: o.fetch ?? options.fetch ?? globalThis.fetch,
      signal: o.signal ?? options.signal
    }
  }

  /**
   * One call. `retry`: only for what can be repeated without effect (reads
   * and deletes), once, after a 429, a 5xx or a failed connection.
   */
  const call = async <T>(
    o: Options,
    method: string,
    path: string,
    init: { body?: BodyInit; headers?: Record<string, string> } = {},
    retry = false
  ): Promise<T> => {
    const r = resolve(o)
    const stream = init.body instanceof ReadableStream
    const attempt = async (): Promise<Response> => {
      try {
        return await r.fetch(`${r.root}${path}`, {
          method,
          body: init.body,
          headers: { authorization: `Bearer ${r.token}`, ...init.headers },
          signal: r.signal,
          ...(stream ? { duplex: 'half' } : {})
        } as RequestInit)
      } catch (err) {
        if (r.signal?.aborted) throw err
        throw new FilesError(
          'network_error',
          `Faable Files could not be reached: ${(err as Error).message}`,
          undefined,
          { cause: err }
        )
      }
    }
    let res: Response
    try {
      res = await attempt()
    } catch (err) {
      if (!retry || !(err instanceof FilesError)) throw err
      await new Promise(ok => setTimeout(ok, 500))
      res = await attempt()
    }
    if (retry && (res.status === 429 || res.status >= 500)) {
      const after = Number(res.headers.get('retry-after'))
      await res.body?.cancel()
      await new Promise(ok =>
        setTimeout(ok, after > 0 ? Math.min(after, 5) * 1000 : 500)
      )
      res = await attempt()
    }
    if (res.status === 204) return undefined as T
    const text = await res.text()
    let data: unknown = undefined
    try {
      data = text ? JSON.parse(text) : undefined
    } catch {
      // not JSON: a proxy's page
    }
    if (!res.ok) {
      const e = (data ?? {}) as { error?: string; message?: string }
      throw new FilesError(
        e.error ?? (res.status >= 500 ? 'unavailable' : 'invalid_request'),
        e.message ?? e.error ?? `HTTP ${res.status}`,
        res.status
      )
    }
    return data as T
  }

  return {
    /** Uploads a file. With `access: 'public'`, its `url` is on the CDN. */
    put: async (
      pathname: string,
      body: PutBody,
      o: PutOptions
    ): Promise<FileInfo> => {
      if (o?.access !== 'public' && o?.access !== 'private') {
        throw new FilesError(
          'invalid_request',
          "put: access must be 'public' or 'private'"
        )
      }
      const headers: Record<string, string> = {
        'content-type': o.contentType ?? contentTypeOf(pathname, body),
        'x-access': o.access,
        'x-add-random-suffix': o.addRandomSuffix === false ? '0' : '1',
        'x-allow-overwrite': o.allowOverwrite ? '1' : '0'
      }
      if (o.cacheControlMaxAge !== undefined) {
        headers['x-cache-control-max-age'] = String(o.cacheControlMaxAge)
      }
      const w = await call<Wire>(o, 'PUT', `/objects/${encodePath(pathname)}`, {
        body: toFetchBody(body),
        headers
      })
      return fromWire(w)
    },

    /** Deletes files, by URL or pathname. What is not there is no error. */
    del: async (target: string | string[], o: Options = {}): Promise<void> => {
      const all = (Array.isArray(target) ? target : [target]).map(pathnameOf)
      for (let i = 0; i < all.length; i += MAX_DELETE) {
        await call(
          o,
          'DELETE',
          '/objects',
          {
            body: JSON.stringify({ pathnames: all.slice(i, i + MAX_DELETE) }),
            headers: { 'content-type': 'application/json' }
          },
          true
        )
      }
    },

    /** A page of files, by pathname. */
    list: async (o: ListOptions = {}): Promise<ListResult> => {
      const q = new URLSearchParams()
      if (o.prefix) q.set('prefix', o.prefix)
      if (o.limit) q.set('limit', String(o.limit))
      if (o.cursor) q.set('cursor', o.cursor)
      const qs = q.size ? `?${q}` : ''
      const page = await call<{
        results: Wire[]
        has_more: boolean
        cursor: string | null
      }>(o, 'GET', `/objects${qs}`, {}, true)
      return {
        blobs: page.results.map(fromWire),
        hasMore: page.has_more,
        ...(page.cursor ? { cursor: page.cursor } : {})
      }
    },

    /** A file's metadata. Throws `not_found` if there is none. */
    head: async (target: string, o: Options = {}): Promise<FileInfo> =>
      fromWire(
        await call<Wire>(
          o,
          'GET',
          `/meta/${encodePath(pathnameOf(target))}`,
          {},
          true
        )
      ),

    /** A second name for a file, without moving its bytes. */
    copy: async (
      from: string,
      to: string,
      o: Options & { allowOverwrite?: boolean } = {}
    ): Promise<FileInfo> =>
      fromWire(
        await call<Wire>(o, 'POST', '/objects/copy', {
          body: JSON.stringify({
            from: pathnameOf(from),
            to,
            allow_overwrite: o.allowOverwrite ?? false
          }),
          headers: { 'content-type': 'application/json' }
        })
      ),

    /**
     * A URL that reads one file, private or public, until it expires:
     * `expiresIn` seconds, 3600 by default, 7 days at most.
     */
    getSignedUrl: async (
      target: string,
      o: Options & { expiresIn?: number } = {}
    ): Promise<{ url: string; expiresAt: Date }> => {
      const r = await call<{ url: string; expires_at: string }>(
        o,
        'POST',
        `/signed-url/${encodePath(pathnameOf(target))}`,
        {
          body: JSON.stringify(
            o.expiresIn === undefined ? {} : { expires_in: o.expiresIn }
          ),
          headers: { 'content-type': 'application/json' }
        },
        true
      )
      return { url: r.url, expiresAt: new Date(r.expires_at) }
    },

    /**
     * A token for a browser to upload one file, as `@faable/files/client`
     * does through {@link handleUpload}. It works once, for that pathname,
     * until `validUntil`, and dies with the store token that asked for it.
     */
    createUploadToken: async (
      pathname: string,
      o: UploadTokenOptions = {}
    ): Promise<UploadToken> => {
      const body: Record<string, unknown> = { pathname }
      if (o.access) body.access = o.access
      if (o.maximumSizeInBytes !== undefined) {
        body.max_size = o.maximumSizeInBytes
      }
      if (o.allowedContentTypes) body.content_types = o.allowedContentTypes
      if (o.validUntil !== undefined) {
        body.expires_in = Math.max(
          1,
          Math.ceil((o.validUntil - Date.now()) / 1000)
        )
      }
      if (o.addRandomSuffix !== undefined) {
        body.add_random_suffix = o.addRandomSuffix
      }
      if (o.allowOverwrite !== undefined) {
        body.allow_overwrite = o.allowOverwrite
      }
      if (o.cacheControlMaxAge !== undefined) {
        body.cache_control_max_age = o.cacheControlMaxAge
      }
      if (o.callbackUrl) body.callback_url = o.callbackUrl
      if (o.tokenPayload !== undefined) body.token_payload = o.tokenPayload
      const r = await call<{
        token: string
        upload_url: string
        pathname: string
        expires_at: string
      }>(o, 'POST', '/upload-tokens', {
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' }
      })
      return {
        token: r.token,
        uploadUrl: r.upload_url,
        pathname: r.pathname,
        expiresAt: new Date(r.expires_at)
      }
    }
  }
}

export type FilesClient = ReturnType<typeof createFilesClient>

const shared = createFilesClient()
export const put = shared.put
export const del = shared.del
export const list = shared.list
export const head = shared.head
export const copy = shared.copy
export const getSignedUrl = shared.getSignedUrl
export const createUploadToken = shared.createUploadToken
