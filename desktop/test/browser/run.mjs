// The agents' browser for real (desktop/test/browser/harness.ts), from the repo root or desktop/:
//
//   npm run test:browser -w desktop                  → every scenario, then the restart check
//   npm run test:browser -w desktop -- --only marcos  → only the scenarios whose name has «marcos»
//   npm run test:browser -w desktop -- --keep        → keeps the temporary folder (profile, site, results)
//   npm run test:browser -w desktop -- --screen 1024x670 → its windows as on a smaller display (GitHub's runner)
//
// It builds the harness with esbuild and runs it twice in the project's Electron, on a temporary profile folder: the
// second run checks that a cookie survived the first one's quit. Hidden windows only; nothing reaches the internet,
// the person's Faro or her profiles.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = resolve(here, '../..')
const require = createRequire(join(desktop, 'package.json'))
const args = process.argv.slice(2)
const only = args.includes('--only') ? ['--only', args[args.indexOf('--only') + 1]] : []
const keep = args.includes('--keep')
const screen = args.includes('--screen') ? ['--screen', args[args.indexOf('--screen') + 1]] : []

const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'faro-browser-harness-'))
const out = join(dir, 'harness.cjs')
const esbuild = require('esbuild')
esbuild.buildSync({
  entryPoints: [join(here, 'harness.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: out,
  external: ['electron', 'bufferutil', 'utf-8-validate'],
  // The server code the bridge pulls in reads import.meta.url at load (backups.ts): in a CommonJS bundle it is the bundle's own file.
  define: { 'import.meta.url': '__importMetaUrl' },
  banner: { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
  logLevel: 'warning',
})
for (const preload of ['browser-storage-preload', 'remote-pointer-preload']) esbuild.buildSync({ entryPoints: [join(desktop, 'src', `${preload}.ts`)], bundle: true, platform: 'node', format: 'cjs', outfile: join(dir, `${preload}.cjs`), external: ['electron'], logLevel: 'warning' })
// The server history check can run from this CommonJS harness too.
esbuild.buildSync({ entryPoints: [join(desktop, '../server/src/services/opened-host.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'opened-host.js'), logLevel: 'warning' })
const electron = require('electron')

let failed = 0
const phases = only.length && !/cookie|legacy/i.test(only[1]) ? [1] : [1, 2]
for (const phase of phases) {
  console.log(`\n── fase ${phase} ──`)
  const r = spawnSync(electron, [out, '--dir', dir, '--phase', String(phase), ...only, ...screen], { stdio: 'inherit', env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^ELECTRON_(ENABLE_LOGGING|RUN_AS_NODE)$/.test(k))), timeout: 10 * 60_000 })
  const file = join(dir, `results-${phase}.json`)
  const results = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [{ name: `fase ${phase}`, ok: false, detail: `salió con ${r.status ?? r.signal}` }]
  failed += results.filter((x) => !x.ok).length
}
console.log(failed ? `\n${failed} escenario(s) fallaron` : '\nTodos los escenarios pasaron')
if (keep) console.log(`Carpeta: ${dir}`)
else rmSync(dir, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
