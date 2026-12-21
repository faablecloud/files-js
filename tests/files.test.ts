import { type IncomingMessage, type Server, createServer } from 'node:http'
import { type AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import {
  FilesError,
  copy,
  createFilesClient,
  del,
  getSignedUrl,
  head,
  list,
  pathnameOf,
  put
} from '../src/index.js'

const HEX = 'a'.repeat(24)
const TOKEN = `fft_${HEX}_${'b'.repeat(43)}`
const ROOT = `/v1/stores/store_${HEX}`

type Seen = {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: Buffer
}
type Answer = {
  status: number
  body?: unknown
  headers?: Record<string, string>
}

// A stand-in for files.faable.com: records what arrives, answers from a queue
// (or with `reply`).
let seen: Seen[] = []
let queue: Answer[] = []
const ok = (o: Partial<Record<string, unknown>> = {}) => ({
  url: 'https://s-1.files.faable.link/a.webp',
  pathname: 'a.webp',
  access: 'public',
  size: 3,
  content_type: 'image/webp',
  cache_control: 'public, max-age=2592000',
  sha256: 'f'.repeat(64),
  uploaded_at: '2026-12-21T10:00:00.000Z',
  ...o
})
let server: Server
let base: string

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    seen.push({
      method: req.method!,
      url: req.url!,
      headers: req.headers,
      body: Buffer.concat(chunks)
    })
    const a = queue.shift() ?? { status: 200, body: ok() }
    res.writeHead(a.status, {
      'content-type': 'application/json',
      ...a.headers
    })
    res.end(
      a.body === undefined
        ? undefined
        : typeof a.body === 'string'
          ? a.body
          : JSON.stringify(a.body)
    )
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.FAABLE_FILES_TOKEN = TOKEN
  process.env.FAABLE_FILES_URL = base
})
afterAll(() => new Promise<void>(r => server.close(() => r())))
beforeEach(() => {
  seen = []
  queue = []
})

test('put: the file is the body, the options are headers', async () => {
  const f = await put('renders/año 1.webp', Buffer.from('abc'), {
    access: 'public'
  })
  const r = seen[0]!
  expect(r.method).toBe('PUT')
  expect(r.url).toBe(`${ROOT}/objects/renders/a%C3%B1o%201.webp`)
  expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`)
  expect(r.headers['content-type']).toBe('image/webp')
  expect(r.headers['x-access']).toBe('public')
  expect(r.headers['x-add-random-suffix']).toBe('1')
  expect(r.headers['x-allow-overwrite']).toBe('0')
  expect(r.headers['x-cache-control-max-age']).toBeUndefined()
  expect(r.body.toString()).toBe('abc')
  expect(f).toEqual({
    url: 'https://s-1.files.faable.link/a.webp',
    pathname: 'a.webp',
    access: 'public',
    size: 3,
    contentType: 'image/webp',
    cacheControl: 'public, max-age=2592000',
    sha256: 'f'.repeat(64),
    uploadedAt: new Date('2026-12-21T10:00:00.000Z')
  })
})

test('put: every option, and the content type from where it can be told', async () => {
  await put('a', 'x', {
    access: 'private',
    contentType: 'text/csv',
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 60
  })
  expect(seen[0]!.headers).toMatchObject({
    'content-type': 'text/csv',
    'x-access': 'private',
    'x-add-random-suffix': '0',
    'x-allow-overwrite': '1',
    'x-cache-control-max-age': '60'
  })
  await put('photo', new Blob(['x'], { type: 'image/png' }), {
    access: 'public'
  })
  expect(seen[1]!.headers['content-type']).toBe('image/png')
  await put('data.bin', new Uint8Array([1, 2]), { access: 'public' })
  expect(seen[2]!.headers['content-type']).toBe('application/octet-stream')
  expect([...seen[2]!.body]).toEqual([1, 2])
})

test('put: a Node stream goes as it is read, whole', async () => {
  const parts = Array.from({ length: 50 }, (_, i) => Buffer.alloc(1024, i))
  await put('big.bin', Readable.from(parts), { access: 'private' })
  const r = seen[0]!
  expect(r.body.equals(Buffer.concat(parts))).toBe(true)
  expect(r.headers['transfer-encoding']).toBe('chunked')

  const web = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('web '))
      c.enqueue(new TextEncoder().encode('stream'))
      c.close()
    }
  })
  await put('w.txt', web, { access: 'private' })
  expect(seen[1]!.body.toString()).toBe('web stream')
  expect(seen[1]!.headers['content-type']).toBe('text/plain')
})

test('put: no access, no upload', async () => {
  await expect(
    // @ts-expect-error — access is required
    put('a.webp', 'x', {})
  ).rejects.toMatchObject({ code: 'invalid_request' })
  expect(seen).toHaveLength(0)
})

test('the token: from the environment, from the call, or a clear error', async () => {
  const other = `fft_${'c'.repeat(24)}_${'d'.repeat(43)}`
  await head('a.webp', { token: other })
  expect(seen[0]!.url).toBe(`/v1/stores/store_${'c'.repeat(24)}/meta/a.webp`)
  expect(seen[0]!.headers.authorization).toBe(`Bearer ${other}`)

  queue = [
    { status: 200, body: { results: [], has_more: false, cursor: null } }
  ]
  const client = createFilesClient({ token: other, baseUrl: `${base}/` })
  await client.list()
  expect(seen[1]!.url).toBe(`/v1/stores/store_${'c'.repeat(24)}/objects`)

  const saved = process.env.FAABLE_FILES_TOKEN
  delete process.env.FAABLE_FILES_TOKEN
  try {
    await expect(list()).rejects.toMatchObject({
      code: 'invalid_token',
      message: expect.stringContaining('FAABLE_FILES_TOKEN')
    })
    await expect(list({ token: 'vercel_blob_rw_x' })).rejects.toMatchObject({
      code: 'invalid_token'
    })
  } finally {
    process.env.FAABLE_FILES_TOKEN = saved
  }
  expect(seen).toHaveLength(2)
})

test('what the service refuses is a FilesError with its code', async () => {
  queue = [
    {
      status: 409,
      body: { error: 'already_exists', message: 'a.webp exists' }
    }
  ]
  const err = await put('a.webp', 'x', { access: 'public' }).catch(e => e)
  expect(err).toBeInstanceOf(FilesError)
  expect(err).toMatchObject({
    code: 'already_exists',
    status: 409,
    message: 'a.webp exists'
  })

  queue = [{ status: 413, body: { error: 'quota_exceeded' } }]
  await expect(put('a', 'x', { access: 'public' })).rejects.toMatchObject({
    code: 'quota_exceeded',
    message: 'quota_exceeded'
  })

  // A proxy's page, not the service.
  queue = [
    { status: 502, body: '<html>bad gateway</html>' },
    { status: 502, body: '<html>bad gateway</html>' }
  ]
  await expect(head('a.webp')).rejects.toMatchObject({
    code: 'unavailable',
    status: 502
  })
})

test('reads and deletes are tried twice; an upload is not', async () => {
  queue = [
    { status: 503, body: { error: 'unavailable' } },
    { status: 200, body: { results: [], has_more: false, cursor: null } }
  ]
  expect(await list()).toEqual({ blobs: [], hasMore: false })
  expect(seen).toHaveLength(2)

  seen = []
  queue = [{ status: 503, body: { error: 'unavailable' } }]
  await expect(put('a', 'x', { access: 'public' })).rejects.toMatchObject({
    code: 'unavailable'
  })
  expect(seen).toHaveLength(1)

  seen = []
  queue = [
    { status: 429, body: { error: 'rate_limited' } },
    { status: 429, body: { error: 'rate_limited' } }
  ]
  await expect(head('a')).rejects.toMatchObject({ code: 'rate_limited' })
  expect(seen).toHaveLength(2)
})

test('a service that cannot be reached is a network_error', async () => {
  const client = createFilesClient({ baseUrl: 'http://127.0.0.1:9' })
  await expect(
    client.put('a', 'x', { access: 'public' })
  ).rejects.toMatchObject({ code: 'network_error' })
})

test('del: by URL or pathname, a hundred at a time', async () => {
  queue = [{ status: 200, body: { deleted: [] } }]
  await del([
    'https://s-1.files.faable.link/r/a%C3%B1o%201.webp',
    `https://files.faable.com/v1/o/store_${HEX}/docs/x.pdf?exp=1&sig=s`,
    'plain/path.txt'
  ])
  expect(seen[0]!.method).toBe('DELETE')
  expect(seen[0]!.url).toBe(`${ROOT}/objects`)
  expect(JSON.parse(seen[0]!.body.toString())).toEqual({
    pathnames: ['r/año 1.webp', 'docs/x.pdf', 'plain/path.txt']
  })

  seen = []
  await del(Array.from({ length: 250 }, (_, i) => `f${i}`))
  expect(seen.map(s => JSON.parse(s.body.toString()).pathnames.length)).toEqual(
    [100, 100, 50]
  )
})

test('list: a page, and the cursor to the next', async () => {
  queue = [
    {
      status: 200,
      body: { results: [ok()], has_more: true, cursor: 'Y3Vy' }
    }
  ]
  const page = await list({ prefix: 'renders/', limit: 10, cursor: 'abc' })
  expect(seen[0]!.url).toBe(
    `${ROOT}/objects?prefix=renders%2F&limit=10&cursor=abc`
  )
  expect(page.hasMore).toBe(true)
  expect(page.cursor).toBe('Y3Vy')
  expect(page.blobs[0]!.contentType).toBe('image/webp')
})

test('head, copy and getSignedUrl', async () => {
  queue = [{ status: 404, body: { error: 'not_found' } }]
  await expect(
    head('https://s-1.files.faable.link/gone.webp')
  ).rejects.toMatchObject({ code: 'not_found', status: 404 })
  expect(seen[0]!.url).toBe(`${ROOT}/meta/gone.webp`)

  await copy('https://s-1.files.faable.link/a.webp', 'keep/a.webp', {
    allowOverwrite: true
  })
  expect(seen[1]!.url).toBe(`${ROOT}/objects/copy`)
  expect(JSON.parse(seen[1]!.body.toString())).toEqual({
    from: 'a.webp',
    to: 'keep/a.webp',
    allow_overwrite: true
  })

  queue = [
    {
      status: 200,
      body: {
        url: 'https://files.faable.com/v1/o/x?exp=1&sig=2',
        expires_at: '2026-12-21T11:00:00.000Z'
      }
    }
  ]
  const s = await getSignedUrl('docs/año.pdf', { expiresIn: 600 })
  expect(seen[2]!.method).toBe('POST')
  expect(seen[2]!.url).toBe(`${ROOT}/signed-url/docs/a%C3%B1o.pdf`)
  expect(JSON.parse(seen[2]!.body.toString())).toEqual({ expires_in: 600 })
  expect(s).toEqual({
    url: 'https://files.faable.com/v1/o/x?exp=1&sig=2',
    expiresAt: new Date('2026-12-21T11:00:00.000Z')
  })
})

test('pathnameOf: a pathname stays, a URL gives its own', () => {
  expect(pathnameOf('a/b c.webp')).toBe('a/b c.webp')
  expect(pathnameOf('https://s-1.files.faable.link/a/b%20c.webp')).toBe(
    'a/b c.webp'
  )
  expect(
    pathnameOf(`https://files.faable.com/v1/o/store_${HEX}/a.pdf?exp=1&sig=x`)
  ).toBe('a.pdf')
})

test('a pathname with # ? or % is a pathname, not a query', async () => {
  await put('a#1?b=%2.txt', 'x', { access: 'private' })
  expect(seen[0]!.url).toBe(`${ROOT}/objects/a%231%3Fb%3D%252.txt`)
  await head('a#1?b=%2.txt')
  expect(seen[1]!.url).toBe(`${ROOT}/meta/a%231%3Fb%3D%252.txt`)
})

test('a read that could not connect is tried again; an upload is not', async () => {
  let calls = 0
  const flaky: typeof fetch = async (input, init) => {
    if (++calls === 1) throw new TypeError('fetch failed')
    return fetch(input, init)
  }
  const client = createFilesClient({ fetch: flaky })
  await client.head('a.webp')
  expect(calls).toBe(2)

  calls = 0
  await expect(
    client.put('a.webp', 'x', { access: 'public' })
  ).rejects.toMatchObject({ code: 'network_error' })
  expect(calls).toBe(1)
})
