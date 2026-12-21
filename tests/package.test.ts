import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'vite'
import { expect, test } from 'vitest'

// What gets published: needs `npm run build` first. Inside the repository,
// so that `@faable/files` resolves to itself through its own `exports`.
const dir = () => mkdtempSync(join(resolve('node_modules'), '.t-'))

const bundle = (code: string) => {
  const root = dir()
  writeFileSync(join(root, 'main.js'), code)
  return build({
    root,
    configFile: false,
    logLevel: 'silent',
    build: { write: false, lib: { entry: 'main.js', formats: ['es'] } }
  })
}

test('the store token cannot end up in a browser', async () => {
  await expect(
    bundle(`import { put } from '@faable/files'; console.log(put)`)
  ).rejects.toThrow()
})

test('the browser half bundles for a browser, with nothing of the server', async () => {
  const out = await bundle(
    `import { upload } from '@faable/files/client'; console.log(upload)`
  )
  const code = (out as { output: { code: string }[] }[])[0]!.output[0]!.code
  expect(code).toContain('files.generate-upload-token')
  expect(code).not.toMatch(/node:crypto|FAABLE_FILES_TOKEN|createHmac/)
})

test('plain Node loads it, with nothing to install', () => {
  const out = execFileSync(
    'node',
    [
      '--input-type=module',
      '-e',
      `console.log(Object.keys(await import('@faable/files')).sort().join())`
    ],
    { encoding: 'utf8' }
  )
  expect(out.trim()).toBe(
    'FilesError,copy,createFilesClient,createUploadToken,del,getSignedUrl,handleUpload,head,list,pathnameOf,put,verifyCallback'
  )
  const pkg = JSON.parse(
    execFileSync('cat', ['package.json'], { encoding: 'utf8' })
  )
  expect(pkg.dependencies).toBeUndefined()
})
