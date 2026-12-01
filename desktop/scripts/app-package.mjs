// The package.json inside Faro.app: the app's identity and its update settings, which desktop/src/updater.ts reads
// from there. Every release key and repo travels: during a key rotation (faro.updates.publicKeys) the installed copies
// must accept both keys, or none of them could verify the next version.
//
//   node desktop/scripts/app-package.mjs <out> <version> <build>   (run from desktop/, reads ./package.json)
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { carriedKeys } from '../src/update-core.ts'

const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : [])

export function appPackage(pkg, version, build, variant = '') {
  const u = pkg?.faro?.updates ?? {}
  const repo = typeof u.repo === 'string' ? u.repo : ''
  // The lists are the union with the single values: a reader that prefers the list (`publicKeys ?? publicKey`, as
  // builds before carriedKeys did) still finds the key when package.json only sets publicKey.
  const repos = [...new Set([...list(u.repos), ...list([repo])])]
  const updates = { repos, repo, publicKeys: carriedKeys(u), publicKey: typeof u.publicKey === 'string' ? u.publicKey : '' }
  const cleanVariant = typeof variant === 'string' ? variant.trim() : ''
  const productName = cleanVariant ? `Faro ${cleanVariant}` : 'Faro'
  return {
    name: 'faro-desktop',
    productName,
    version,
    main: 'dist/main.cjs',
    faro: { build: Number(build), ...(cleanVariant ? { variant: cleanVariant } : {}), updates },
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [out, version, build, variant] = process.argv.slice(2)
  writeFileSync(out, JSON.stringify(appPackage(JSON.parse(readFileSync('package.json', 'utf8')), version, build, variant ?? process.env.FARO_VARIANT ?? '')))
}
