import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

// `--sha256`: after a reviewed change to the server's dependencies or to the pins in linux-dependencies.json, the graph
// is resolved the same way (with the Node and npm of the build image) in a scratch folder beside <build directory>,
// and the value for lockSha256 is printed instead of checked. Nothing is kept.
const reprint = process.argv[2] === '--sha256'
if (process.argv.length !== (reprint ? 4 : 3)) throw new Error('Usage: node prepare-linux-dependencies.mjs [--sha256] <build directory>')
const destination = resolve(process.argv[reprint ? 3 : 2])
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

/** The lockfile's SHA-256, its keys in order: what lockSha256 pins. */
function lockDigest(directory) {
  const canonical = JSON.stringify(readJson(join(directory, 'package-lock.json')), (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
  return createHash('sha256').update(canonical).digest('hex')
}

function verify(directory) {
  if (!isDeepStrictEqual(readJson(join(directory, 'package.json')), manifest)) {
    throw new Error('The build directory contains a different package manifest.')
  }
  if (lockDigest(directory) !== pins.lockSha256) {
    throw new Error('The Linux dependency graph differs from the reviewed snapshot. Check the npm version and the lockfile.')
  }
}

if (reprint || !existsSync(destination)) {
  const scratch = mkdtempSync(join(dirname(destination), '.faro-linux-npm-'))
  try {
    writeFileSync(join(scratch, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
    // With --sha256, npm's own output goes to stderr: stdout is only the value.
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry=https://registry.npmjs.org', '--before=' + pins.registrySnapshot], { cwd: scratch, stdio: reprint ? ['inherit', 2, 'inherit'] : 'inherit' })
    const file = join(scratch, 'package-lock.json')
    const lock = readJson(file)
    // Registry funding links do not participate in installation and may change after publication.
    for (const entry of Object.values(lock.packages)) delete entry.funding
    writeFileSync(file, JSON.stringify(lock, null, 2) + '\n')
    if (reprint) {
      console.log(lockDigest(scratch))
    } else {
      verify(scratch)
      try {
        renameSync(scratch, destination)
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
if (!reprint) {
  verify(destination)
  console.log('Verified the complete Linux dependency graph, including installation paths, origins and integrity.')
}
