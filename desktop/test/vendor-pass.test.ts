import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * vendor-pass.mjs downloads the audited Proton Pass package. The Web Store only serves the newest version, so a
 * failed or different answer must lead to the pinned copy, and an HTTP error must say so instead of being hashed
 * as if it were the package («The official Pass package changed»).
 */
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'vendor-pass.mjs')

async function run(sourceStatus: number, pinnedStatus: number) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-vendor-pass-test-')))
  mkdirSync(join(dir, 'scripts'))
  cpSync(SCRIPT, join(dir, 'scripts', 'vendor-pass.mjs'))
  // It checks the unpacked folder with the tree hash it imports.
  cpSync(join(import.meta.dirname, '..', 'scripts', 'pass-tree.mjs'), join(dir, 'scripts', 'pass-tree.mjs'))
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url ?? '')
    const status = req.url === '/pinned.crx' ? pinnedStatus : sourceStatus
    res.writeHead(status); res.end(status === 200 ? 'a newer package' : 'error page')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    const env = { PATH: process.env.PATH ?? '', FARO_PASS_SOURCE_URL: `http://127.0.0.1:${port}/store`, FARO_PASS_CRX_URL: `http://127.0.0.1:${port}/pinned.crx` }
    return await new Promise<{ code: number | null, err: string, hits: string[] }>(resolve => {
      const child = spawn(process.execPath, [join(dir, 'scripts', 'vendor-pass.mjs')], { env })
      let err = ''; child.stderr.on('data', d => { err += d })
      child.on('close', code => resolve({ code, err, hits }))
    })
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }) }
}

test('an HTTP error from the Web Store and from the pinned copy is reported as a download failure, not as a changed package', async () => {
  const r = await run(500, 404)
  assert.notEqual(r.code, 0)
  assert.deepEqual(r.hits, ['/store', '/pinned.crx'])
  assert.match(r.err, /could not be downloaded \(HTTP 500 from 127\.0\.0\.1/)
  assert.doesNotMatch(r.err, /not the audited/)
})

test('a newer package from the Web Store sends the build to the pinned copy before it gives up', async () => {
  const r = await run(200, 404)
  assert.notEqual(r.code, 0)
  assert.deepEqual(r.hits, ['/store', '/pinned.crx'])
  assert.match(r.err, /not the audited 1\.43\.0/)
})
