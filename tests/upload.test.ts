import { createHash, createHmac } from 'node:crypto'
import { type IncomingMessage, type Server, createServer } from 'node:http'
import { type AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { upload } from '../src/client.js'
import {
  FilesError,
  createUploadToken,
  handleUpload,
  verifyCallback
} from '../src/index.js'

const HEX = 'c'.repeat(24)
const TOKEN = `fft_${HEX}_${'d'.repeat(43)}`
const ROOT = `/v1/stores/store_${HEX}`
const KEY = createHash('sha256').update(TOKEN).digest('hex')

type Seen = {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}
const wire = (o: Record<string, unknown> = {}) => ({
  url: 'https://s-1.files.faable.link/u/a-x.webp',
  pathname: 'u/a-x.webp',
  access: 'public',
  size: 4,
  content_type: 'image/webp',
  cache_control: 'public, max-age=2592000',
  sha256: 'e'.repeat(64),
  uploaded_at: '2026-12-21T10:00:00.000Z',
  ...o
})

// One server that is both Faable Files and the app: `/api/upload` is the
// app's route, calling handleUpload as an app would.
let seen: Seen[] = []
let files: { status: number; body: unknown }[] = []
let decide: (p: string, c: string | null) => Promise<object> = async () => ({})
let completed: ReturnType<typeof vi.fn>
let server: Server
let base: string

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    seen.push({
      method: req.method!,
      url: req.url!,
      headers: req.headers,
      body
    })
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.url === '/api/upload') {
      try {
        return send(
          200,
          await handleUpload({
            body,
            request: {
              url: 'https://app.example.com/api/upload',
              headers: req.headers
            },
            onBeforeGenerateToken: decide as never,
            onUploadCompleted: completed as never
          })
        )
      } catch (err) {
        return send(403, { error: (err as FilesError).code ?? 'refused' })
      }
    }
    const a = files.shift()
    if (a) return send(a.status, a.body)
    if (req.url === `${ROOT}/upload-tokens`) {
      const b = JSON.parse(body)
      return send(201, {
        token: `ffu_${HEX}_payload.sig`,
        pathname: b.pathname,
        upload_url: `${base}${ROOT}/objects/${b.pathname}`,
        expires_at: '2026-12-21T10:10:00.000Z'
      })
    }
    return send(201, wire())
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.FAABLE_FILES_TOKEN = TOKEN
  process.env.FAABLE_FILES_URL = base
})
afterAll(() => new Promise<void>(r => server.close(() => r())))
beforeEach(() => {
  seen = []
  files = []
  decide = async () => ({})
  completed = vi.fn(async () => {})
})

test('createUploadToken: what the app decides, as the service reads it', async () => {
  const t = await createUploadToken('u/a.webp', {
    access: 'public',
    maximumSizeInBytes: 5_000_000,
    allowedContentTypes: ['image/*'],
    validUntil: Date.now() + 60_000,
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 600,
    callbackUrl: 'https://app.example.com/cb',
    tokenPayload: 'p'
  })
  const r = seen[0]!
  expect(r.url).toBe(`${ROOT}/upload-tokens`)
  expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`)
  const b = JSON.parse(r.body)
  expect(b).toMatchObject({
    pathname: 'u/a.webp',
    access: 'public',
    max_size: 5_000_000,
    content_types: ['image/*'],
    add_random_suffix: false,
    allow_overwrite: true,
    cache_control_max_age: 600,
    callback_url: 'https://app.example.com/cb',
    token_payload: 'p'
  })
  expect(b.expires_in).toBeGreaterThan(55)
  expect(b.expires_in).toBeLessThanOrEqual(60)
  expect(t.token).toMatch(/^ffu_/)
  expect(t.expiresAt).toEqual(new Date('2026-12-21T10:10:00.000Z'))
})

test('a browser uploads through the app: the store token never leaves it', async () => {
  decide = vi.fn(async () => ({
    allowedContentTypes: ['image/webp'],
    maximumSizeInBytes: 1000,
    tokenPayload: '{"user":"u1"}'
  }))
  const blob = await upload(
    'u/a.webp',
    new Blob(['webp'], { type: 'image/webp' }),
    {
      access: 'public',
      handleUploadUrl: `${base}/api/upload`,
      clientPayload: 'from-the-page'
    }
  )
  expect(decide).toHaveBeenCalledWith('u/a.webp', 'from-the-page')
  const [asked, issued, put] = seen
  expect(asked!.url).toBe('/api/upload')
  expect(asked!.headers.authorization).toBeUndefined()
  expect(JSON.parse(issued!.body)).toMatchObject({
    pathname: 'u/a.webp',
    access: 'public',
    content_types: ['image/webp'],
    max_size: 1000,
    token_payload: '{"user":"u1"}',
    callback_url: 'https://app.example.com/api/upload'
  })
  expect(put!.method).toBe('PUT')
  expect(put!.url).toBe(`${ROOT}/objects/u/a.webp`)
  expect(put!.headers.authorization).toBe(`Bearer ffu_${HEX}_payload.sig`)
  expect(put!.headers['content-type']).toBe('image/webp')
  expect(put!.body).toBe('webp')
  expect(blob.url).toBe('https://s-1.files.faable.link/u/a-x.webp')
  expect(blob.uploadedAt).toEqual(new Date('2026-12-21T10:00:00.000Z'))
  expect(
    seen.some(s => s.body.includes(TOKEN) && s.url !== `${ROOT}/upload-tokens`)
  ).toBe(false)
})

test('no callback where Faable Files could not reach it, or nobody listens', async () => {
  const ask = (url?: string, done?: unknown) =>
    handleUpload({
      body: { type: 'files.generate-upload-token', payload: { pathname: 'a' } },
      request: { url, headers: {} },
      onBeforeGenerateToken: async () => ({}),
      onUploadCompleted: done as never
    })
  await ask('http://localhost:3000/api/upload', async () => {})
  await ask('https://localhost/api/upload', async () => {})
  await ask('https://app.example.com/api/upload')
  for (const s of seen) expect(JSON.parse(s.body).callback_url).toBeUndefined()
})

test('refusals reach the browser as FilesError', async () => {
  decide = async () => {
    throw new FilesError('forbidden', 'no')
  }
  await expect(
    upload('a.webp', 'x', {
      access: 'public',
      handleUploadUrl: `${base}/api/upload`
    })
  ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

  decide = async () => ({})
  files = [
    {
      status: 201,
      body: {
        token: 'ffu_x',
        pathname: 'a',
        upload_url: `${base}${ROOT}/objects/a`,
        expires_at: '2026-12-21T10:10:00.000Z'
      }
    },
    { status: 413, body: { error: 'too_large', message: 'At most 5 bytes' } }
  ]
  await expect(
    upload('a', '123456', {
      access: 'public',
      handleUploadUrl: `${base}/api/upload`
    })
  ).rejects.toMatchObject({
    code: 'too_large',
    status: 413,
    message: 'At most 5 bytes'
  })
})

/** The callback as Faable Files sends it (files/src/lib/callbacks.ts). */
const callback = (o: { sent_at?: string; key?: string } = {}) => {
  const body = JSON.stringify({
    type: 'upload.completed',
    sent_at: o.sent_at ?? new Date().toISOString(),
    payload: { blob: wire(), token_payload: '{"user":"u1"}' }
  })
  const sig = `sha256=${createHmac('sha256', o.key ?? KEY)
    .update(body)
    .digest('hex')}`
  return { body, sig }
}

test('the callback: checked, then onUploadCompleted', async () => {
  const { body, sig } = callback()
  const res = await fetch(`${base}/api/upload`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-faable-signature': sig },
    body
  })
  expect(await res.json()).toEqual({ type: 'upload.completed', response: 'ok' })
  expect(completed).toHaveBeenCalledOnce()
  const ev = completed.mock.calls[0]![0]
  expect(ev.tokenPayload).toBe('{"user":"u1"}')
  expect(ev.blob.contentType).toBe('image/webp')

  // Parsed by a framework first: the same bytes come back.
  await handleUpload({
    body: JSON.parse(body),
    request: { headers: new Headers({ 'x-faable-signature': sig }) },
    onBeforeGenerateToken: async () => ({}),
    onUploadCompleted: completed as never
  })
  expect(completed).toHaveBeenCalledTimes(2)
})

test('a callback not signed by Faable Files, or stale, does nothing', async () => {
  const run = (body: string, sig: string | undefined) =>
    handleUpload({
      body,
      request: { headers: { 'x-faable-signature': sig } },
      onBeforeGenerateToken: async () => ({}),
      onUploadCompleted: completed as never
    })
  const good = callback()
  await expect(
    run(good.body.replace('u1', 'u2'), good.sig)
  ).rejects.toMatchObject({ code: 'invalid_signature' })
  await expect(run(good.body, undefined)).rejects.toMatchObject({
    code: 'invalid_signature'
  })
  const otherKey = callback({
    key: createHash('sha256').update('fft_other').digest('hex')
  })
  await expect(run(otherKey.body, otherKey.sig)).rejects.toMatchObject({
    code: 'invalid_signature'
  })
  const old = callback({
    sent_at: new Date(Date.now() - 6 * 60_000).toISOString()
  })
  await expect(run(old.body, old.sig)).rejects.toMatchObject({
    code: 'invalid_signature'
  })
  expect(completed).not.toHaveBeenCalled()
  expect(verifyCallback(TOKEN, good.body, good.sig)).toBe(true)
})
