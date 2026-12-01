import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'mobile/community-workspace.json'), 'utf8'))
const lockFile = join(root, 'package-lock.json')

function verify(file) {
  const lock = JSON.parse(readFileSync(file, 'utf8'))
  // Funding links are registry metadata. Installation fields, including origins and integrity hashes, are checked.
  for (const entry of Object.values(lock.packages)) delete entry.funding
  const canonical = JSON.stringify(lock, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
  if (createHash('sha256').update(canonical).digest('hex') !== manifest.faroDependencyDigest) {
    throw new Error('The mobile dependency graph differs from the reviewed snapshot. Check the npm version and preserve any local changes.')
  }
}

if (!existsSync(lockFile)) {
  const scratch = mkdtempSync(join(root, '.faro-mobile-lock-'))
  try {
    for (const dir of ['', 'ui', 'mobile', 'mobile/plugins/faro-secure', 'mobile/plugins/faro-tailscale']) {
      mkdirSync(join(scratch, dir), { recursive: true })
      copyFileSync(join(root, dir, 'package.json'), join(scratch, dir, 'package.json'))
    }
    const npm = process.env.npm_execpath
    if (!npm) throw new Error('Run npm run setup from the Faro checkout.')
    execFileSync(process.execPath, [npm, 'install', '--package-lock-only', '--ignore-scripts', '--no-audit',
      '--no-fund', '--before=' + manifest.faroRegistrySnapshot], { cwd: scratch, stdio: 'inherit' })
    const generated = join(scratch, 'package-lock.json')
    verify(generated)
    try {
      linkSync(generated, lockFile)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
verify(lockFile)
console.log('Verified the mobile npm lock, package origins and integrity hashes.')
