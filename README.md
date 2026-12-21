# @faable/files

Store your app's files in [Faable Files](https://faable.com): uploads from your
server, public files served through a CDN, and signed URLs for private ones.
Faable Files is in a closed beta.

```sh
npm install @faable/files
```

It has no dependencies and runs on Node 22+ and other server runtimes with
`fetch`. It is for servers only: it uses your store's token, which must never
reach a browser (a browser bundle that imports it fails to build).

## Set up

Create a store and a token for it in your project, then give the token to your
app as `FAABLE_FILES_TOKEN`. Every call reads it from there, or takes
`{ token }`.

## Upload

```ts
import { put } from '@faable/files'

const file = await put('renders/configuration.webp', buffer, {
  access: 'public'
})
file.url // https://<store>.files.faable.link/renders/configuration-<random>.webp
```

The body can be a string, a `Buffer` or any `ArrayBuffer` view, a `Blob`, a web
`ReadableStream` or a Node stream (`fs.createReadStream`, an incoming request).
A stream is sent as it is read, never held whole. Up to 100 MB a file.

| Option               | Default                                        |
| -------------------- | ---------------------------------------------- |
| `access`             | Required: `'public'` or `'private'`            |
| `contentType`        | From the extension, a `Blob`'s type, or binary |
| `addRandomSuffix`    | `true`: 16 random characters before the ext.   |
| `allowOverwrite`     | `false`: the same pathname again is an error   |
| `cacheControlMaxAge` | 30 days; how long browsers and the CDN keep it |

A public file is served to anyone with its URL. Its URL cannot be guessed while
`addRandomSuffix` is on. HTML, SVG, JavaScript and XML files are always served
as downloads, never as pages.

## Private files

A private file has no URL (`url` is `null`). To hand one out, sign a URL that
reads it until it expires:

```ts
import { getSignedUrl } from '@faable/files'

const { url, expiresAt } = await getSignedUrl('invoices/2026-12.pdf', {
  expiresIn: 600 // seconds; 3600 by default, 7 days at most
})
```

## Read, list, copy, delete

Wherever a file is named, its pathname and any of its URLs both work.

```ts
import { copy, del, head, list } from '@faable/files'

const info = await head(file.url) // size, contentType, sha256, uploadedAt…

let page = await list({ prefix: 'renders/' })
while (page.hasMore)
  page = await list({ prefix: 'renders/', cursor: page.cursor })

await copy(file.url, 'archive/configuration.webp') // no bytes move
await del([file.url, 'archive/configuration.webp'])
```

## Errors

What the service refuses is a `FilesError` with a stable `code` and the HTTP
`status`:

| `code`                             | When                                           |
| ---------------------------------- | ---------------------------------------------- |
| `not_found`                        | There is no file at that pathname              |
| `already_exists`                   | The pathname is taken and overwriting is off   |
| `too_large`, `quota_exceeded`      | The file is over 100 MB, or the store is full  |
| `invalid_token`, `read_only_token` | A missing or revoked token, or a read-only one |
| `not_available`                    | The project is not in the beta                 |
| `invalid_pathname`                 | Empty, `.` or `..` segments, control chars     |
| `rate_limited`                     | Over 600 calls a minute for one token          |
| `network_error`                    | Faable Files could not be reached              |

Reads and deletes are tried once more after a 429, a 5xx or a failed connection.
Uploads and copies are not.

## Several stores

```ts
import { createFilesClient } from '@faable/files'

const media = createFilesClient({ token: process.env.MEDIA_FILES_TOKEN })
await media.put('a.png', png, { access: 'public' })
```

## Coming from `@vercel/blob`

`put`, `del`, `list`, `head` and `copy` keep their names and arguments, and a
result has the `url`, `pathname` and `contentType` you read there: change the
import and the token. Differences: `access` can also be `'private'` (and is not
needed by `copy`, which keeps the source's), `addRandomSuffix` is on by default,
results have no `downloadUrl`, and `list` pages by pathname.

## License

MIT
