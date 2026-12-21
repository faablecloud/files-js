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
    'FilesError,copy,createFilesClient,del,getSignedUrl,head,list,pathnameOf,put'
  )
  const pkg = JSON.parse(
    execFileSync('cat', ['package.json'], { encoding: 'utf8' })
  )
  expect(pkg.dependencies).toBeUndefined()
})
