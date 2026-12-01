import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { parseJson } from '../util.ts'

/*
 * The keys she types for a connector of the gallery (a token, an API key, an OAuth client secret) never go in the
 * environment its process is started with: any process of the same user can read that (sysctl KERN_PROCARGS2), the
 * boxes included, and no Seatbelt rule closes it. They travel as the first line on the connector's stdin
 * (ConfiguredStdio in mcp.ts) and a preload sets them inside the process, before the connector's code loads:
 *
 *   - npx connectors: Faro installs the pinned package into the connector's own box folder (npm, with no keys) and
 *     runs its bin with Node directly, `node --require connector-preload/keys.cjs <bin>`. Never through npx: npx and
 *     whatever it starts in between would carry the keys in their environments.
 *   - uvx connectors: `uv tool install` (no keys) into the box folder, then the installed program runs with
 *     PYTHONPATH on connector-preload/, whose sitecustomize.py does the same inside Python.
 *
 * The connector can do with its key exactly what it could: it gets the same values in process.env. A connector that
 * cannot start this way (its program is not Node or Python code, or Faro does not know how to unwrap its arguments)
 * keeps the environment, and the table in `STAYS_IN_ENVIRONMENT` says which of the gallery and why. The same goes for
 * one she or her agent adds by hand: when its command is `npx` or `uvx` with a package, it starts the same way.
 */

/** Names of the line Faro writes and of the mark in the environment that tells the preload to read it. */
export const CONFIG_MARK = 'FARO_CONNECTOR_CONFIG'

/** The folder with keys.cjs and sitecustomize.py (copied beside the server's bundle by its build). */
export const PRELOAD_DIR = join(import.meta.dirname, 'connector-preload')

/** What the runtime itself reads before any preload can run. None of these is a key, so they stay in the environment. */
const AT_START = /^(NODE_|PYTHON|UV_|TZ$)/

/** Catalog connectors that keep their keys in the environment, and why. */
export const STAYS_IN_ENVIRONMENT: Record<string, string> = {
  telegram: 'its npm package is a launcher for a Go program: there is no Node process of ours to set the keys in, and the program itself can only be given them in its environment',
}

/** Where the values go: the ones the runtime reads at start-up stay in the environment, the rest travel on stdin. */
export function splitEnvironment(env: Record<string, string>): { early: Record<string, string>; late: Record<string, string> } {
  const early: Record<string, string> = {}
  const late: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) (AT_START.test(k) ? early : late)[k] = v
  return { early, late }
}

/** `npx -y <spec> <rest…>`: the package and the arguments for it. Null for anything else (`-p`, `-c`, no package). */
export function npxPackage(args: string[]): { spec: string; rest: string[] } | null {
  let i = 0
  while (args[i] === '-y' || args[i] === '--yes') i++
  const spec = args[i]
  if (!spec || spec.startsWith('-')) return null
  return { spec, rest: args.slice(i + 1) }
}

/** `uvx [--python V] [--from SPEC] <program[@version]> <rest…>`. Null for any other option. */
export function uvxTool(args: string[]): { install: string; python?: string; with?: string[]; exe: string; rest: string[] } | null {
  let python: string | undefined
  let from: string | undefined
  const withPackages: string[] = []
  let i = 0
  while (args[i]?.startsWith('-')) {
    const value = args[i + 1]
    if (value === undefined || value.startsWith('-')) return null
    if (args[i] === '--python') python = value
    else if (args[i] === '--from') from = value
    else if (args[i] === '--with' && /^[A-Za-z0-9][A-Za-z0-9._-]*==[0-9]+(?:\.[0-9]+)+(?:[a-zA-Z0-9.-]*)$/.test(value)) withPackages.push(value)
    else return null
    i += 2
  }
  const program = args[i]
  if (!program || !/^[A-Za-z0-9][A-Za-z0-9._-]*(?:@.+)?$/.test(program) || (from && program.includes('@'))) return null
  const rest = args.slice(i + 1)
  if (from) return { install: from, python, ...(withPackages.length ? { with: withPackages } : {}), exe: program, rest }
  const m = program.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:@(.+))?$/)
  if (!m) return null
  return { install: m[2] ? `${m[1]}==${m[2]}` : m[1]!, python, ...(withPackages.length ? { with: withPackages } : {}), exe: m[1]!, rest }
}

export interface KeylessDeps {
  /** Cancels a superseded connection before it records an installation. */
  signal?: AbortSignal
  /** The connector's own folder. */
  box: string
  /** The Node that runs the server. */
  node: string
  /** The npm and uv programs to run (Runtimes.resolve), resolved only when a connector needs them. */
  npm: () => Promise<string>
  uv: () => Promise<string>
  /** Runs a program in the connector's box with no keys (the same box and environment the connector gets, minus them). */
  run: (command: string, args: string[], env?: Record<string, string>) => Promise<void>
}

export interface KeylessLaunch {
  command: string
  args: string[]
  /** Added to the connector's environment: nothing secret. */
  env: Record<string, string>
}

/**
 * How to start a connector so that its keys are not in its environment, or null when it cannot (it then runs as it
 * always did). Installs what is missing first, with no keys in anything that runs. A connector of the gallery that is
 * listed in `STAYS_IN_ENVIRONMENT` is left as it is; any other one is unwrapped when its command is `npx` or `uvx`.
 */
export async function keylessLaunch(cfg: { catalogId: string | null; command: string | null; args: string[] }, deps: KeylessDeps): Promise<KeylessLaunch | null> {
  if (cfg.catalogId && STAYS_IN_ENVIRONMENT[cfg.catalogId]) return null
  // A build that did not ship the preloads would start the connector without its keys: say so instead.
  if (!existsSync(join(PRELOAD_DIR, 'keys.cjs')) || !existsSync(join(PRELOAD_DIR, 'sitecustomize.py'))) throw new Error('connector-preload is missing from this build')
  if (cfg.command === 'npx') {
    const pkg = npxPackage(cfg.args)
    return pkg ? nodeLaunch(pkg, deps) : null
  }
  if (cfg.command === 'uvx') {
    const tool = uvxTool(cfg.args)
    return tool ? pythonLaunch(tool, deps) : null
  }
  return null
}

const INSTALLED = '.faro-installed'

/*
 * The box is the connector's own folder: it writes there, and what it left can be anything (a FIFO, a link out of the
 * box, a huge file). Faro reads only regular files there, opened without waiting (a FIFO's open waits for a writer and
 * would hold the server's thread) and checked on what was opened, and at most BOX_READ_MAX bytes. It writes a new file
 * in place of what is there, in a folder of the box that is not a link out of it.
 */
const BOX_READ_MAX = 4 * 1024 * 1024

/** A regular file of the box, up to `max` bytes; null for anything else. */
function boxRead(file: string, max = BOX_READ_MAX): Buffer | null {
  let fd: number
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    const buf = Buffer.alloc(Math.min(max, st.size))
    let n = 0
    for (let got = 1; got > 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, n)
    return buf.subarray(0, n)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

const boxText = (file: string) => boxRead(file)?.toString('utf8') ?? ''

/** Writes `data` as a new file where `file` was (whatever was there goes; a FIFO there would hold the write). */
function boxWrite(file: string, data: string) {
  rmSync(file, { recursive: true, force: true })
  writeFileSync(file, data, { flag: 'wx', mode: 0o600 })
}

/** `<box>/<name>` as a folder of the box: what is there and is not a folder (a link out of the box) goes first. */
function boxFolder(box: string, name: string): string {
  const dir = join(box, name)
  let st
  try {
    st = lstatSync(dir)
  } catch {}
  if (st && !st.isDirectory()) rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (realpathSync(dir) !== join(realpathSync(box), name)) throw new Error(`${name} is not a folder of the connector's box`)
  return dir
}

function recorded(dir: string): string | null {
  return parseJson<{ spec?: string }>(boxText(join(dir, INSTALLED)), {}).spec ?? null
}

function inside(file: string, folder: string): boolean {
  return file === folder || file.startsWith(folder + sep)
}

async function nodeLaunch({ spec, rest }: { spec: string; rest: string[] }, deps: KeylessDeps): Promise<KeylessLaunch | null> {
  deps.signal?.throwIfAborted()
  const dir = boxFolder(deps.box, 'faro-node')
  // Installed once per version: a package that turns out not to be Node code is not installed again at each start.
  if (recorded(dir) !== spec || !existsSync(join(dir, 'node_modules'))) {
    boxWrite(join(dir, 'package.json'), '{"private":true}\n')
    const npm = await deps.npm()
    deps.signal?.throwIfAborted()
    await deps.run(npm, ['install', '--prefix', dir, '--save-exact', '--no-audit', '--no-fund', '--no-package-lock', '--loglevel=error', spec])
    deps.signal?.throwIfAborted()
    boxWrite(join(dir, INSTALLED), JSON.stringify({ spec }))
  }
  const file = nodeEntry(dir)
  return file ? { command: deps.node, args: ['--require', join(PRELOAD_DIR, 'keys.cjs'), file, ...rest], env: { [CONFIG_MARK]: '1' } } : null
}

/** The JavaScript file the installed package's bin names, as npx picks it, or null if it is not Node code. */
function nodeEntry(dir: string): string | null {
  const manifest = parseJson<{ dependencies?: Record<string, string> }>(boxText(join(dir, 'package.json')), {})
  const names = Object.keys(manifest.dependencies ?? {})
  if (names.length !== 1) return null
  const pkgDir = join(dir, 'node_modules', names[0]!)
  const pkg = parseJson<{ bin?: string | Record<string, string> }>(boxText(join(pkgDir, 'package.json')), {})
  const unscoped = names[0]!.split('/').pop()!
  const bin = typeof pkg.bin === 'string' ? pkg.bin : Object.keys(pkg.bin ?? {}).length === 1 ? Object.values(pkg.bin!)[0] : pkg.bin?.[unscoped]
  if (!bin) return null
  let file: string
  try {
    file = realpathSync(join(pkgDir, bin))
    if (!inside(file, realpathSync(pkgDir))) return null
  } catch {
    return null
  }
  const head = boxRead(file, 128)?.toString('latin1')
  if (head === undefined) return null
  return /\.(c|m)?js$/.test(file) || (head.startsWith('#!') && /\bnode\b/.test(head.split('\n')[0]!)) ? file : null
}

async function pythonLaunch(tool: NonNullable<ReturnType<typeof uvxTool>>, deps: KeylessDeps): Promise<KeylessLaunch | null> {
  deps.signal?.throwIfAborted()
  const dir = boxFolder(deps.box, 'faro-uv')
  const bin = join(dir, 'bin', tool.exe)
  const wanted = JSON.stringify([tool.install, tool.python ?? null, tool.exe, tool.with ?? []])
  if (recorded(dir) !== wanted || !existsSync(bin)) {
    mkdirSync(join(dir, 'bin'), { recursive: true, mode: 0o700 })
    const uv = await deps.uv()
    deps.signal?.throwIfAborted()
    await deps.run(uv, ['tool', 'install', ...(tool.python ? ['--python', tool.python] : []), ...(tool.with ?? []).flatMap(p => ['--with', p]), '--from', tool.install, tool.exe], { UV_TOOL_DIR: join(dir, 'tools'), UV_TOOL_BIN_DIR: join(dir, 'bin') })
    deps.signal?.throwIfAborted()
    boxWrite(join(dir, INSTALLED), JSON.stringify({ spec: wanted }))
  }
  if (!existsSync(bin)) return null
  const head = boxRead(bin, 256)?.toString('latin1')
  if (!head?.startsWith('#!')) return null
  return { command: bin, args: tool.rest, env: { PYTHONPATH: PRELOAD_DIR, [CONFIG_MARK]: '1' } }
}
