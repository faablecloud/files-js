/**
 * Faable Files from a server: the shape of `@vercel/blob`, so that moving
 * from there is changing the import. Every call takes the store's token
 * from `FAABLE_FILES_TOKEN`, or from `{ token }`.
 */

export type Access = 'public' | 'private'

/** A file as Faable Files keeps it. */
export type FileInfo = {
  /**
   * Where a public file is served, through the CDN. `null` for a private
   * one: read it through {@link getSignedUrl}.
   */
  url: string | null
  pathname: string
  access: Access
  /** Bytes. */
  size: number
  contentType: string
  cacheControl: string
  /** Hex SHA-256 of the bytes; also the file's ETag. */
  sha256: string
  uploadedAt: Date
}

export type Options = {
  /** The store's token. Default: `process.env.FAABLE_FILES_TOKEN`. */
  token?: string
  /** Default: `process.env.FAABLE_FILES_URL`, or https://files.faable.com. */
  baseUrl?: string
  fetch?: typeof fetch
  signal?: AbortSignal
}

export type PutBody =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream<Uint8Array>
  // A Node stream (fs.createReadStream, a request) is one of these.
  | AsyncIterable<Uint8Array>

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

/**
 * What the service answered other than a success. `code` is stable:
 * `not_found`, `already_exists`, `quota_exceeded`, `too_large`,
 * `not_available` (the project is not in the beta), `invalid_token`,
 * `read_only_token`, `invalid_pathname`, `rate_limited`, `invalid_request`;
 * `network_error` when the service could not be reached.
 */
export class FilesError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'FilesError'
  }
}

const DEFAULT_URL = 'https://files.faable.com'
const TOKEN_RE = /^fft_([0-9a-f]{24})_[\w-]{43}$/
const MAX_DELETE = 100

const env = (name: string): string | undefined =>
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

const TYPES: Record<string, string> = {
  avif: 'image/avif',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  json: 'application/json',
  zip: 'application/zip',
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  xml: 'application/xml',
  woff2: 'font/woff2'
}

const contentTypeOf = (pathname: string, body: PutBody): string => {
  const ext = /\.([a-z0-9]+)$/i.exec(pathname)?.[1]?.toLowerCase()
  if (ext && TYPES[ext]) return TYPES[ext]
  if (typeof Blob !== 'undefined' && body instanceof Blob && body.type) {
    return body.type
  }
  return 'application/octet-stream'
}

type Wire = {
  url: string | null
  pathname: string
  access: Access
  size: number
  content_type: string
  cache_control: string
  sha256: string
  uploaded_at: string
}

const fromWire = (o: Wire): FileInfo => ({
  url: o.url,
  pathname: o.pathname,
  access: o.access,
  size: o.size,
  contentType: o.content_type,
  cacheControl: o.cache_control,
  sha256: o.sha256,
  uploadedAt: new Date(o.uploaded_at)
})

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
