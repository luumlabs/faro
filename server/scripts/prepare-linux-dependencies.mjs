import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

if (process.argv.length !== 3) throw new Error('Usage: node prepare-linux-dependencies.mjs <build directory>')
const destination = resolve(process.argv[2])
const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const pins = readJson(new URL('../deploy/linux-dependencies.json', import.meta.url))
const server = readJson(new URL('../package.json', import.meta.url))
const manifest = {
  name: 'faro-linux-build',
  version: '0.0.0',
  private: true,
  dependencies: server.dependencies,
  // Pin the hoisted versions used by the server bundle, including the mail encodings in Proton.
  devDependencies: { ...pins.rootVersions, ...server.devDependencies },
  overrides: pins.overrides,
}

function verify(directory) {
  if (!isDeepStrictEqual(readJson(join(directory, 'package.json')), manifest)) {
    throw new Error('The build directory contains a different package manifest.')
  }
  const lock = readJson(join(directory, 'package-lock.json'))
  const canonical = JSON.stringify(lock, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
  if (createHash('sha256').update(canonical).digest('hex') !== pins.lockSha256) {
    throw new Error('The Linux dependency graph differs from the reviewed snapshot. Check the npm version and the lockfile.')
  }
}

if (!existsSync(destination)) {
  const scratch = mkdtempSync(join(dirname(destination), '.faro-linux-npm-'))
  try {
    writeFileSync(join(scratch, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry=https://registry.npmjs.org', '--before=' + pins.registrySnapshot], { cwd: scratch, stdio: 'inherit' })
    const file = join(scratch, 'package-lock.json')
    const lock = readJson(file)
    // Registry funding links do not participate in installation and may change after publication.
    for (const entry of Object.values(lock.packages)) delete entry.funding
    writeFileSync(file, JSON.stringify(lock, null, 2) + '\n')
    verify(scratch)
    try {
      renameSync(scratch, destination)
    } catch (error) {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
verify(destination)
console.log('Verified the complete Linux dependency graph, including installation paths, origins and integrity.')
