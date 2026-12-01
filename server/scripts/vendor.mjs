// Copies the runtime closure of packages the bundled server loads at runtime (not bundled: Actual Budget and
// its native SQLite; sherpa-onnx with ONNX Runtime, for dictation on the Mac; node-llama-cpp with its prebuilt
// llama.cpp for Metal, for search by meaning on the Mac) from the workspace node_modules into
// server/build/vendor/node_modules, for the .app.
//
// Each dependency is found the way Node finds it from the package that needs it: in that package's own node_modules
// first, then in each folder above, up to the workspace's. A package nested in another's node_modules travels inside
// that one's copy. A dependency that is not installed fails the build (an optional one is skipped: another platform's).
import { createHash } from 'node:crypto'
import { builtinModules } from 'node:module'
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { keepBundledLicenses } from './bundled-licenses.mjs'

const headless = process.argv[2] === '--headless-linux'
if (process.argv.length > (headless ? 3 : 2) || (headless && (process.platform !== 'linux' || !['arm64', 'x64'].includes(process.arch)))) {
  throw new Error('Use --headless-linux on a Linux arm64 or x64 build host.')
}
const sqlitePrebuilds = headless ? [`prebuilds/linux-${process.arch}.node`] : ['prebuilds/darwin-arm64.node', 'prebuilds/darwin-x64.node']
const workspace = resolve(import.meta.dirname, '../..')
const root = join(workspace, 'node_modules')
const vendor = resolve(import.meta.dirname, '../build/vendor')
const out = join(vendor, 'node_modules')
// Not shipped: the package.json and the license files of what is bundled inside the copied dist files (below), which
// scripts/licenses.mjs reads (--copied) so that the license file of the app carries them.
const bundledOut = join(vendor, 'bundled')
rmSync(vendor, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
mkdirSync(bundledOut, { recursive: true })

/** The folder Node would load `name` from, for code in `from` (a package folder, or the workspace). */
function find(name, from) {
  for (let d = from; ; d = dirname(d)) {
    if (basename(d) !== 'node_modules') {
      const dir = join(d, 'node_modules', name)
      if (existsSync(join(dir, 'package.json'))) return dir
    }
    if (d === workspace || dirname(d) === d) return null
  }
}

// What the server loads of each package, when that is less than all of it. @actual-app/api's dist/index.js is one
// bundle: its only import besides Node's own modules is better-sqlite3, so the rest of its dependencies (its core
// sources, hyperformula, date-fns, sql.js…) are dead weight in the app: hashed at every start, carried by every update.
// better-sqlite3 is loaded from lib/ and the prebuild for the Mac (the other systems' prebuilds are never used).
// `follow`: the only dependencies worth copying; `only`: the entries of the package that are copied.
const RUNTIME = {
  '@actual-app/api': { follow: ['better-sqlite3'], only: ['package.json', 'dist'] },
  'better-sqlite3': { only: ['package.json', 'LICENSE', 'lib', ...sqlitePrebuilds, 'build/Release/better_sqlite3.node'] },
  // node-llama-cpp, as its worker uses it (services/embed-worker.mjs): what Node loads when it embeds a text, traced on
  // the real model (its dist/index.js imports all of it), and the prebuilt Metal binary. Not what only its command line
  // and its build from source use (cmake-js, yargs, ignore, validate-npm-package-name, node-addon-api's headers, the
  // llama.cpp sources in llama/gitRelease.bundle, its templates): Faro never builds nor downloads llama.cpp. The one file
  // of llama/ it reads is the release its prebuilt binaries are for.
  'node-llama-cpp': {
    follow: ['@huggingface/jinja', 'async-retry', 'bytes', 'chalk', 'chmodrp', 'cross-spawn', 'env-var', 'filenamify', 'fs-extra', 'ipull', 'is-unicode-supported', 'lifecycle-utils', 'log-symbols', 'nanoid', 'ora', 'pretty-ms', 'proper-lockfile', 'semver', 'simple-git', 'slice-ansi', 'stdout-update', 'strip-ansi', 'which', '@node-llama-cpp/mac-arm64-metal'],
    only: ['package.json', 'LICENSE', 'dist', 'llama/binariesGithubRelease.json', ...['ansi-regex', 'ansi-styles', 'is-fullwidth-code-point', 'isexe', 'nanoid', 'slice-ansi', 'strip-ansi', 'which'].map((n) => `node_modules/${n}`)],
  },
  '@node-llama-cpp/mac-arm64-metal': { only: ['package.json', 'LICENSE', 'dist', 'bins/mac-arm64-metal'] },
  // node-llama-cpp's downloader, imported with it and never used by Faro: not its command line (commander), its store
  // (lowdb) nor its optional native add-on (@reflink/reflink, a binary of its own to sign).
  ipull: {
    follow: ['@tinyhttp/content-disposition', 'async-retry', 'chalk', 'ci-info', 'cli-spinners', 'eventemitter3', 'filenamify', 'fs-extra', 'is-unicode-supported', 'lifecycle-utils', 'lodash.debounce', 'pretty-bytes', 'pretty-ms', 'sleep-promise', 'slice-ansi', 'stdout-update', 'strip-ansi'],
    only: ['package.json', 'LICENSE', 'dist', ...['ansi-regex', 'ansi-styles', 'is-fullwidth-code-point', 'lifecycle-utils', 'parse-ms', 'pretty-ms', 'slice-ansi', 'strip-ansi'].map((n) => `node_modules/${n}`)],
  },
}
const SKIPPED = new Set(['test', 'tests', 'docs', '.github'])
const seen = new Set()
// Local dictation and the Metal embedding worker are offered only by the Mac runtime.
const macPackages = ['@actual-app/api', 'sherpa-onnx-node', 'node-llama-cpp']
const roots = headless ? ['@actual-app/api'] : macPackages
const queue = roots.map((name) => ({ name, from: workspace, optional: false, by: 'server' }))
while (queue.length) {
  const { name, from, optional, by } = queue.shift()
  const dir = find(name, from)
  if (!dir) {
    if (optional) continue
    console.error(`vendor: ${name}, which ${by} needs, is not installed (npm ci)`)
    process.exit(1)
  }
  const rel = relative(root, dir)
  if (seen.has(rel)) continue
  seen.add(rel)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const optionalDeps = pkg.optionalDependencies ?? {}
  for (const dep of Object.keys({ ...pkg.dependencies, ...optionalDeps })) {
    const rule = RUNTIME[pkg.name]
    if (rule && !(rule.follow ?? []).includes(dep)) continue
    queue.push({ name: dep, from: dir, optional: dep in optionalDeps, by: pkg.name })
  }
  if (rel.split(sep).includes('node_modules')) {
    // Nested: already inside the copy of the package that holds it.
    if (!existsSync(join(out, rel, 'package.json'))) {
      console.error(`vendor: ${rel} was not copied with the package that holds it`)
      process.exit(1)
    }
    continue
  }
  // What is inside a test, tests, docs or .github folder, source maps and type declarations stay out: judged by the path
  // inside the package, never by the folders above it (a checkout under ~/test/ still copies everything).
  const only = RUNTIME[pkg.name]?.only
  const wanted = (inside) => !only || inside === '' || only.some((e) => inside === e || inside.startsWith(`${e}/`) || e.startsWith(`${inside}/`))
  const skip = (src) => {
    const inside = relative(dir, src).split(sep).join('/')
    if (pkg.name === '@actual-app/api' && inside === 'dist/browser.js') return true
    return !wanted(inside) || inside.split('/').slice(0, -1).some((part) => SKIPPED.has(part)) || src.endsWith('.map') || /\.d\.[cm]?ts$/.test(src)
  }
  cpSync(dir, join(out, rel), { recursive: true, dereference: true, filter: (src) => !skip(src) })
  if (!existsSync(join(out, rel, 'package.json'))) {
    console.error(`vendor: ${rel} was not copied (${join(out, rel)} has no package.json)`)
    process.exit(1)
  }
}
// What is inlined in @actual-app/api's dist/index.js (a bundle: its source map names every file it holds) is code of
// other packages that travels in the app all the same, HyperFormula (GPL-3.0) and about twenty MIT, Apache, BSD and
// BlueOak ones among them: each one's package.json and license files are kept aside in vendor/bundled for
// scripts/licenses.mjs (bundled-licenses.mjs). A package the map names that is not installed fails the build.
{
  const api = find('@actual-app/api', workspace)
  try {
    keepBundledLicenses({ mapFile: join(api, 'dist', 'index.js.map'), find: (name) => find(name, api), outDir: bundledOut })
  } catch (e) {
    console.error(`vendor: ${e.message}`)
    process.exit(1)
  }
}
// What the server needs from the copy must be there, and the Actual bundle must not ask for a package that was not
// copied (a new Actual release that bundles less, or more, shows here and not in the app).
const must = ['@actual-app/api/dist/index.js', 'better-sqlite3/lib/index.js']
if (!headless) must.push('sherpa-onnx-node/package.json',
  'sherpa-onnx-darwin-arm64/sherpa-onnx.node', 'sherpa-onnx-darwin-arm64/libonnxruntime.dylib',
  'node-llama-cpp/dist/index.js', 'node-llama-cpp/llama/binariesGithubRelease.json',
  '@node-llama-cpp/mac-arm64-metal/dist/index.js', '@node-llama-cpp/mac-arm64-metal/bins/mac-arm64-metal/llama-addon.node',
  '@node-llama-cpp/mac-arm64-metal/bins/mac-arm64-metal/libggml-metal.so')
for (const f of must) {
  if (!existsSync(join(out, f))) {
    console.error(`vendor: ${f} is missing from the copy`)
    process.exit(1)
  }
}
if (!existsSync(join(out, 'better-sqlite3', sqlitePrebuilds[0])) && !existsSync(join(out, 'better-sqlite3/build/Release/better_sqlite3.node'))) {
  console.error('vendor: better-sqlite3 has no native module for the target in the copy')
  process.exit(1)
}
const actualDir = join(out, '@actual-app/api')
const entryPoint = join(actualDir, 'dist/index.js')
let bundle = readFileSync(entryPoint, 'utf8')
// This author notice from an inlined dependency contains public contacts. Preserve
// the exact upstream notice next to the licenses; the execution path needs no copy.
for (const [comment] of bundle.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
  if (!comment.includes('@author') || !comment.includes('mailto:')) continue
  if (createHash('sha256').update(comment).digest('hex') !== '7e2ad790d39af75218e4a1f9296e89a18904f8b28318861d7d9d6ed858c30b00') {
    throw new Error('Review the updated author notice in the Actual Budget runtime')
  }
  writeFileSync(join(actualDir, 'NOTICE-embedded-authors.txt'), comment + '\n')
  bundle = bundle.replace(comment, '/* See ../NOTICE-embedded-authors.txt. */')
  writeFileSync(entryPoint, bundle)
}

for (const m of bundle.matchAll(/\brequire\(\s*["']([^"'.][^"']*)["']\s*\)/g)) {
  const name = m[1]
  if (name.startsWith('node:') || builtinModules.includes(name.split('/')[0])) continue
  const pkgName = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]
  if (!existsSync(join(out, pkgName, 'package.json'))) {
    console.error(`vendor: @actual-app/api's dist/index.js needs ${pkgName}, which is not in the copy (add it to RUNTIME in vendor.mjs)`)
    process.exit(1)
  }
}
console.log(`vendored ${seen.size} packages:`, [...seen].join(', '))
console.log(`bundled inside @actual-app/api, licenses kept in vendor/bundled: ${readdirSync(bundledOut).length} entries`)
