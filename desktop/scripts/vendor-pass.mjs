// The exact official package audited with Electron 45. No automatic extension updates.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, mkdtempSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { treeHash } from './pass-tree.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = join(root, 'vendor/proton-pass')
const id = 'ghmbeldphafepmbegfdlkpapadhbakde'
const version = '1.43.0'
const sha256 = '9f52c73fb98f9a53ab62d273b659e28e42a488ffaeae18436776080c6e485b9a'
// The hash of the audited tree (pass-tree.mjs): the unpacked folder is checked against it at every build, not only when it is made.
const treeSha256 = '3288abd5b41d330d24d23e866ba949ceb02b4a467acf45ceaf77af311c157e4e'
const pinned = process.env.FARO_PASS_CRX_URL || `https://github.com/luumlabs/faro/releases/download/v0.1.0/proton-pass-${version}.crx`
const source = process.env.FARO_PASS_SOURCE_URL || `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=145.0.0.0&acceptformat=crx3&x=id%3D${id}%26uc`
// A folder that is not exactly the audited tree (changed by hand or by a tool since it was unpacked) is unpacked again
// from the checked package; its marker file says nothing about its files.
const intact = () => {
  try {
    return JSON.parse(readFileSync(join(output, 'faro-source.json'), 'utf8')).sha256 === sha256 && treeHash(output) === treeSha256
  } catch {
    return false
  }
}
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const archive = join(root, 'third-party', `proton-pass-${version}.zip`)
const archiveSha256 = '67c42512899812e08f22de11ec51eec7c267b5a629102768337a2709d846ea23'

async function auditedZip() {
  if (!process.env.FARO_PASS_CRX && !process.env.FARO_PASS_CRX_URL && !process.env.FARO_PASS_SOURCE_URL && existsSync(archive)) {
    const bytes = readFileSync(archive)
    if (digest(bytes) !== archiveSha256) throw new Error('The bundled Proton Pass archive is not the audited ZIP.')
    return bytes
  }
  const download = async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) })
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`)
    return Buffer.from(await res.arrayBuffer())
  }
  let data = null, failure = ''
  if (process.env.FARO_PASS_CRX) data = readFileSync(process.env.FARO_PASS_CRX)
  else data = await download(source).catch(e => { failure = e.message; return null })
  // The Web Store only serves the newest version: once Proton ships another, the audited one comes from Faro's release.
  if (!process.env.FARO_PASS_CRX && (!data || digest(data) !== sha256)) data = await download(pinned).catch(e => { failure ||= e.message; return data })
  if (!data) throw new Error(`The Proton Pass package could not be downloaded (${failure}). Download ${pinned} and build with FARO_PASS_CRX=<that file>.`)
  if (digest(data) !== sha256) throw new Error(`The Proton Pass package is not the audited ${version}. Download ${pinned} and build with FARO_PASS_CRX=<that file>, or audit and pin the new version.`)
  if (data.length < 12 || data.toString('ascii', 0, 4) !== 'Cr24' || data.readUInt32LE(4) !== 3) throw new Error('Invalid CRX3')
  return data.subarray(12 + data.readUInt32LE(8))
}

if (!intact()) {
  const data = await auditedZip()
  const temp = mkdtempSync(join(tmpdir(), 'faro-pass-vendor-'))
  try {
    const zip = join(temp, 'pass.zip'), unpack = join(temp, 'unpacked')
    writeFileSync(zip, data)
    execFileSync('/usr/bin/unzip', ['-q', zip, '-d', unpack])
    const manifest = JSON.parse(readFileSync(join(unpack, 'manifest.json'), 'utf8'))
    const actualId = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)))
    if (manifest.version !== version || actualId !== id) throw new Error('Unexpected Pass identity')
    if (treeHash(unpack) !== treeSha256) throw new Error(`The unpacked Proton Pass ${version} is not the audited tree`)
    rmSync(output, { recursive: true, force: true }); mkdirSync(dirname(output), { recursive: true }); cpSync(unpack, output, { recursive: true })
    writeFileSync(join(output, 'faro-source.json'), JSON.stringify({ id, version, sha256, source, sourceCode: `https://github.com/ProtonMail/WebClients/tree/proton-pass@${version}/applications/pass-extension`, license: 'GPL-3.0 (LICENSE)' }))
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
// The extension is GPL-3.0: its license text travels with it (into Resources/proton-pass in the app).
cpSync(join(root, 'licenses/GPL-3.0.txt'), join(output, 'LICENSE'))
mkdirSync(join(root, 'dist'), { recursive: true })
cpSync(join(root, '../node_modules/electron-chrome-extensions/dist/chrome-extension-api.preload.js'), join(root, 'dist/chrome-extension-api.preload.js'))
cpSync(join(root, '../node_modules/electron-chrome-extensions/LICENSE.md'), join(root, 'dist/electron-chrome-extensions-LICENSE'))
