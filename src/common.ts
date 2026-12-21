/** What the server half and the browser half share. */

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

export type PutBody =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream<Uint8Array>
  // A Node stream (fs.createReadStream, a request) is one of these.
  | AsyncIterable<Uint8Array>

/**
 * What the service answered other than a success. `code` is stable:
 * `not_found`, `already_exists`, `quota_exceeded`, `too_large`,
 * `not_available` (the project is not in the beta), `invalid_token`,
 * `read_only_token`, `invalid_pathname`, `rate_limited`, `invalid_request`;
 * from a browser's upload also `pathname_not_allowed`,
 * `content_type_not_allowed`, `upload_token_used`, `upload_token_expired`
 * and `upload_refused` (your route said no); `invalid_signature` for a
 * callback Faable Files did not sign;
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

export const contentTypeOf = (pathname: string, body: PutBody): string => {
  const ext = /\.([a-z0-9]+)$/i.exec(pathname)?.[1]?.toLowerCase()
  if (ext && TYPES[ext]) return TYPES[ext]
  if (typeof Blob !== 'undefined' && body instanceof Blob && body.type) {
    return body.type
  }
  return 'application/octet-stream'
}

export type Wire = {
  url: string | null
  pathname: string
  access: Access
  size: number
  content_type: string
  cache_control: string
  sha256: string
  uploaded_at: string
}

export const fromWire = (o: Wire): FileInfo => ({
  url: o.url,
  pathname: o.pathname,
  access: o.access,
  size: o.size,
  contentType: o.content_type,
  cacheControl: o.cache_control,
  sha256: o.sha256,
  uploadedAt: new Date(o.uploaded_at)
})
