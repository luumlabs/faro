// Copies the runtime closure of the packages the bundled server loads at run time on the Mac (not bundled:
// sherpa-onnx with ONNX Runtime, for dictation; node-llama-cpp with its prebuilt llama.cpp for Metal, for search by
// meaning) from the workspace node_modules into server/build/vendor/node_modules, for the .app. The Linux server
// loads nothing outside its bundle, so it has no copy.
//
// Each dependency is found the way Node finds it from the package that needs it: in that package's own node_modules
// first, then in each folder above, up to the workspace's. A package nested in another's node_modules travels inside
// that one's copy. A dependency that is not installed fails the build (an optional one is skipped: another platform's).
import { cpSync, existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

if (process.argv.length > 2) throw new Error('vendor.mjs takes no arguments: it copies what the Mac app loads (the Linux server loads nothing outside its bundle).')
const workspace = resolve(import.meta.dirname, '../..')
const root = join(workspace, 'node_modules')
const vendor = resolve(import.meta.dirname, '../build/vendor')
const out = join(vendor, 'node_modules')
rmSync(vendor, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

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

// What the server loads of each package, when that is less than all of it: anything more is dead weight in the app,
// hashed at every start and carried by every update. `follow`: the only dependencies worth copying; `only`: the
// entries of the package that are copied.
const RUNTIME = {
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
const macPackages = ['sherpa-onnx-node', 'node-llama-cpp']
const queue = macPackages.map((name) => ({ name, from: workspace, optional: false, by: 'server' }))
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
    return !wanted(inside) || inside.split('/').slice(0, -1).some((part) => SKIPPED.has(part)) || src.endsWith('.map') || /\.d\.[cm]?ts$/.test(src)
  }
  cpSync(dir, join(out, rel), { recursive: true, dereference: true, filter: (src) => !skip(src) })
  if (!existsSync(join(out, rel, 'package.json'))) {
    console.error(`vendor: ${rel} was not copied (${join(out, rel)} has no package.json)`)
    process.exit(1)
  }
}
// What the server needs from the copy must be there.
const must = ['sherpa-onnx-node/package.json',
  'sherpa-onnx-darwin-arm64/sherpa-onnx.node', 'sherpa-onnx-darwin-arm64/libonnxruntime.dylib',
  'node-llama-cpp/dist/index.js', 'node-llama-cpp/llama/binariesGithubRelease.json',
  '@node-llama-cpp/mac-arm64-metal/dist/index.js', '@node-llama-cpp/mac-arm64-metal/bins/mac-arm64-metal/llama-addon.node',
  '@node-llama-cpp/mac-arm64-metal/bins/mac-arm64-metal/libggml-metal.so']
for (const f of must) {
  if (!existsSync(join(out, f))) {
    console.error(`vendor: ${f} is missing from the copy`)
    process.exit(1)
  }
}
console.log(`vendored ${seen.size} packages:`, [...seen].join(', '))
