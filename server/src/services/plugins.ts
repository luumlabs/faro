import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { Db } from '../db.ts'
import { bus } from '../bus.ts'
import { now, objectSchema, truncate, UserError } from '../util.ts'
import { sandboxed } from '../tools/seatbelt.ts'
import { guardLaunch } from '../tools/app-launch.ts'
import { language, say } from '../i18n/index.ts'

const MAX_OUTPUT = 2_000_000

/*
 * Faro plugins: a folder with plugin.json, optional "instructions" (a skill the agents read), and optional
 * tools written in JavaScript. Each tool runs in its own Node process under Node's permission model: it can
 * read and write only its plugin folder, cannot start other programs, and gets its arguments as JSON on
 * stdin. Agents can write new plugins with plugin_create; a person approves the code before it is installed.
 *
 *   plugins/<slug>/plugin.json   { name, description, glyph, instructions, tools: [{ name, description, parameters, risk, file }] }
 *   plugins/<slug>/<tool>.mjs    export default async function (args) { return 'texto' | { text, data } }
 */

export interface PluginTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 0 read, 1 reversible, 2 asks first. */
  risk: 0 | 1 | 2
  file: string
}

export interface Plugin {
  slug: string
  name: string
  description: string
  glyph: string
  instructions: string
  tools: PluginTool[]
  /** Tools may reach the internet (Node --allow-net). Shown to the person before installing. */
  network: boolean
  createdBy: 'faro' | 'user' | 'agent'
  createdAt: string
  enabled: boolean
}

const RUNNER = `import { pathToFileURL } from 'node:url'
const [file] = process.argv.slice(2)
let input = ''
for await (const chunk of process.stdin) input += chunk
const args = input ? JSON.parse(input) : {}
try {
  const mod = await import(pathToFileURL(file).href)
  const out = await mod.default(args)
  process.stdout.write(JSON.stringify({ ok: true, out }))
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message ?? e) }))
}
`

/** The content of a plugin folder (its data/ folder is hers and does not count). */
function hashFolder(root: string): string {
  const h = createHash('sha256')
  const walk = (rel: string) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (!rel && e.name === 'data') continue
      if (e.isDirectory()) walk(r)
      else if (e.isFile()) h.update(`${r}\0`).update(readFileSync(join(root, r))).update('\0')
    }
  }
  try {
    walk('')
  } catch {}
  return h.digest('hex')
}

/** A real folder of Faro's own (never a link), made when missing. */
function ownFolder(path: string, mode: number) {
  try {
    mkdirSync(path, { mode })
  } catch (e: any) {
    if (e?.code !== 'EEXIST') throw e
  }
  const st = lstatSync(path)
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) throw new Error(`${path} is not a folder of Faro's own`)
}

const there = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const realFolder = (path: string) => {
  const st = there(path)
  return !!st && st.isDirectory() && !st.isSymbolicLink()
}

/**
 * Puts a copy set aside by an update back in its place, with its data/ folder if it had already gone to the new
 * copy. Its folder holds `old` (the copy that was installed) and `next` (the one made ready).
 */
function putBack(work: string, installed: string) {
  const old = join(work, 'old')
  const data = join(work, 'next', 'data')
  if (there(installed) || !there(old)) return
  if (realFolder(old) && !there(join(old, 'data')) && there(data)) renameSync(data, join(old, 'data'))
  renameSync(old, installed)
}

export function slugify(name: string) {
  return name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'plugin'
}

export class Plugins {
  private db: Db
  private dataDir: string
  readonly dir: string
  /** Where the plugins Faro ships are (undefined: none here). */
  private bundled?: string

  constructor(db: Db, dataDir: string, bundledDir?: string) {
    this.db = db
    this.dataDir = dataDir
    mkdirSync(join(dataDir, 'plugins'), { recursive: true })
    // Real path: Node's permission model checks resolved paths (/var → /private/var on macOS).
    this.dir = realpathSync(join(dataDir, 'plugins'))
    writeFileSync(join(this.dir, '.runner.mjs'), RUNNER)
    this.installBundled(bundledDir)
  }

  /**
   * Plugins that ship with Faro are copied once; the person can disable or delete them (a deleted one stays deleted).
   * When an update ships a different copy and the installed one is still exactly what shipped before (nobody edited
   * it), it is replaced, keeping its data/ folder and whether it is on; one she or an agent edited is left alone.
   */
  private installBundled(bundledDir?: string) {
    const bundled = bundledDir !== undefined ? (existsSync(bundledDir) ? bundledDir : undefined) : [resolve(import.meta.dirname, '../../plugins'), resolve(import.meta.dirname, '../plugins')].find((p) => existsSync(p))
    if (!bundled) return
    this.bundled = bundled
    this.putBackSetAside()
    const seen = this.db.setting<string[]>('plugins.bundledSeen', [])
    const hashes = this.db.setting<Record<string, string>>('plugins.bundledHashes', {})
    for (const slug of readdirSync(bundled)) {
      if (!existsSync(join(bundled, slug, 'plugin.json'))) continue
      const shipped = hashFolder(join(bundled, slug))
      const installed = join(this.dir, slug)
      if (!seen.includes(slug)) {
        // Not yet in place: tried again at the next start.
        if (!this.putInPlace(join(bundled, slug), installed)) continue
        seen.push(slug)
        hashes[slug] = shipped
        this.setEnabled(slug, true, false)
        continue
      }
      // An update of an earlier version, cut between its two renames, left the installed copy set aside beside the
      // plugins folder: it goes back, she did not delete it.
      const old = join(this.dataDir, `.plugin-old-${slug}`)
      if (!existsSync(installed) && existsSync(join(old, 'plugin.json'))) {
        try {
          renameSync(old, installed)
        } catch {}
      }
      if (!existsSync(join(installed, 'plugin.json'))) continue // she deleted it
      const mine = hashFolder(installed)
      // Already current. A copy made before hashes were kept that equals this release is the baseline.
      if (mine === shipped) hashes[slug] = shipped
      else if (hashes[slug] && mine === hashes[slug] && this.putInPlace(join(bundled, slug), installed)) hashes[slug] = shipped
    }
    this.db.setSetting('plugins.bundledSeen', seen)
    this.db.setSetting('plugins.bundledHashes', hashes)
  }

  /**
   * Where a plugin Faro ships is made ready before it goes in place: under runtimes/, which every box (the terminal's in
   * «Automático» included) reads but never writes (seatbelt.ts faroClosed). Anywhere in the data folder a command left
   * running could put links inside the copy while it is made, and the copy would write through them into what is closed.
   */
  private updateRoot(): string {
    const runtimes = join(this.dataDir, 'runtimes')
    ownFolder(runtimes, 0o755)
    const root = join(runtimes, 'plugin-updates')
    ownFolder(root, 0o700)
    return root
  }

  /**
   * Puts `source` (a plugin as Faro ships it) at `installed`: a fresh copy in a folder of its own under updateRoot(),
   * renamed into place, so it is never written into a folder already there and a quit halfway never leaves a second
   * copy that lists as a plugin. A copy already installed is set aside beside it first, and its data/ folder (hers)
   * moves to the new one as it is, never read nor copied: a link inside it stays a link. False: nothing changed.
   */
  private putInPlace(source: string, installed: string): boolean {
    let work: string
    try {
      work = mkdtempSync(join(this.updateRoot(), `${basename(installed)}.`))
    } catch {
      return false
    }
    const next = join(work, 'next')
    const old = join(work, 'old')
    try {
      cpSync(source, next, { recursive: true })
      if (there(installed)) {
        renameSync(installed, old)
        // Whatever was at the name is now out of reach of every box: only a folder of its own counts as the copy.
        if (!realFolder(old)) throw new Error(`${installed} is not a folder`)
        if (there(join(old, 'data'))) {
          rmSync(join(next, 'data'), { recursive: true, force: true })
          renameSync(join(old, 'data'), join(next, 'data'))
        }
      }
      renameSync(next, installed)
    } catch {
      try {
        putBack(work, installed)
      } catch {
        return false // left for putBackSetAside at the next start
      }
      rmSync(work, { recursive: true, force: true })
      return false
    }
    rmSync(work, { recursive: true, force: true })
    return true
  }

  /** At start: what an update cut halfway left set aside goes back to its place (she did not delete it); the rest goes. */
  private putBackSetAside() {
    let root: string
    let names: string[]
    try {
      root = this.updateRoot()
      names = readdirSync(root)
    } catch {
      return
    }
    for (const name of names) {
      const work = join(root, name)
      // putInPlace names it <slug>.XXXXXX
      const dot = name.lastIndexOf('.')
      const slug = dot > 0 ? name.slice(0, dot) : ''
      try {
        if (slug) putBack(work, join(this.dir, slug))
        rmSync(work, { recursive: true, force: true })
      } catch {}
    }
  }

  /** The plugins Faro ships that she deleted (they were installed once and are not now), for Ajustes to offer them back. */
  recoverable(): { slug: string; name: string; description: string }[] {
    const bundled = this.bundled
    if (!bundled) return []
    const seen = this.db.setting<string[]>('plugins.bundledSeen', [])
    const out: { slug: string; name: string; description: string }[] = []
    for (const slug of seen) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || existsSync(join(this.dir, slug, 'plugin.json'))) continue
      try {
        const p = JSON.parse(readFileSync(join(bundled, slug, 'plugin.json'), 'utf8'))
        out.push({ slug, name: p.name ?? slug, description: p.description ?? '' })
      } catch {}
    }
    return out
  }

  /** Reinstalls a plugin she deleted, the way it was first installed (putInPlace); it starts on, as then. */
  restoreBundled(slug: string): Plugin {
    const bundled = this.bundled
    if (!bundled || !this.recoverable().some((r) => r.slug === slug)) throw new UserError(say('plugins.pluginNoEncontrado'), 404)
    if (!this.putInPlace(join(bundled, slug), join(this.dir, slug))) throw new UserError(say('plugins.noPudeRecuperarlo'), 500)
    const hashes = this.db.setting<Record<string, string>>('plugins.bundledHashes', {})
    hashes[slug] = hashFolder(join(bundled, slug))
    this.db.setSetting('plugins.bundledHashes', hashes)
    this.setEnabled(slug, true)
    return this.get(slug)
  }

  private enabledSet(): Set<string> {
    return new Set(this.db.setting<string[]>('plugins.enabled', []))
  }

  list(): Plugin[] {
    const enabled = this.enabledSet()
    const out: Plugin[] = []
    for (const slug of readdirSync(this.dir)) {
      const file = join(this.dir, slug, 'plugin.json')
      if (!existsSync(file)) continue
      try {
        const p = JSON.parse(readFileSync(file, 'utf8'))
        out.push({
          slug,
          name: p.name ?? slug,
          description: p.description ?? '',
          glyph: p.glyph ?? 'spark',
          instructions: p.instructions ?? '',
          network: !!p.network,
          tools: (p.tools ?? []).map((t: any) => ({ name: t.name, description: t.description ?? '', parameters: objectSchema(t.parameters), risk: [0, 1, 2].includes(t.risk) ? t.risk : 2, file: t.file })),
          createdBy: p.createdBy ?? 'user',
          createdAt: p.createdAt ?? '',
          enabled: enabled.has(slug),
        })
      } catch {}
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  get(slug: string): Plugin {
    const p = this.list().find((x) => x.slug === slug)
    if (!p) throw new UserError(say('plugins.pluginNoEncontrado'), 404)
    return p
  }

  setEnabled(slug: string, on: boolean, publish = true) {
    const set = this.enabledSet()
    if (on) set.add(slug)
    else set.delete(slug)
    this.db.setSetting('plugins.enabled', [...set])
    if (publish) bus.publish({ type: 'plugins.updated' as any })
  }

  remove(slug: string) {
    this.get(slug)
    rmSync(join(this.dir, slug), { recursive: true, force: true })
    this.setEnabled(slug, false)
  }

  private check(file: string): Promise<void> {
    // The bundled Node is inside Faro.app: it is not started from a copy put in its place.
    try {
      guardLaunch(process.execPath)
    } catch (e) {
      return Promise.reject(e)
    }
    return new Promise((res, rej) => execFile(process.execPath, ['--check', file], { timeout: 10_000 }, (e, _o, stderr) => (e ? rej(new UserError(say('plugins.elCodigoNoEsValidoJoin', { join: stderr.split('\n').slice(0, 4).join(' ') }))) : res())))
  }

  slugFor(name: string) {
    return slugify(name)
  }

  /** Writes (or replaces) a plugin; every tool file is syntax-checked before the plugin is enabled. */
  async write(input: { name: string; description: string; glyph?: string; instructions?: string; network?: boolean; tools?: { name: string; description: string; parameters?: Record<string, unknown>; risk?: number; code: string }[]; createdBy: Plugin['createdBy'] }): Promise<Plugin> {
    if (!input.name?.trim()) throw new UserError(say('plugins.elPluginNecesitaUnNombre'))
    if (!input.instructions?.trim() && !input.tools?.length) throw new UserError(say('plugins.unPluginNecesita'))
    const slug = slugify(input.name)
    const dir = join(this.dir, slug)
    const staging = join(this.dir, `.staging-${slug}`)
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    try {
      const tools: PluginTool[] = []
      for (const t of input.tools ?? []) {
        const toolName = String(t.name ?? '').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40)
        if (!toolName.replace(/_/g, '')) throw new UserError(say('plugins.cadaHerramientaNecesitaUn'))
        if (tools.some((x) => x.name === toolName)) throw new UserError(say('plugins.hayDosHerramientasLlamadas', { toolName }))
        if (typeof t.code !== 'string' || !t.code.trim()) throw new UserError(say('plugins.laHerramientaToolnameNoTiene', { toolName }))
        const file = `${toolName}.mjs`
        const code = /export\s+default/.test(t.code) ? t.code : `export default async function (args) {\n${t.code}\n}\n`
        writeFileSync(join(staging, file), code)
        await this.check(join(staging, file))
        tools.push({ name: toolName, description: String(t.description ?? ''), parameters: objectSchema(t.parameters), risk: ([0, 1, 2].includes(Number(t.risk)) ? Number(t.risk) : 2) as 0 | 1 | 2, file })
      }
      const manifest = { name: input.name.trim(), description: input.description?.trim() ?? '', glyph: input.glyph ?? 'spark', instructions: input.instructions?.trim() ?? '', network: !!input.network, tools, createdBy: input.createdBy, createdAt: now() }
      writeFileSync(join(staging, 'plugin.json'), JSON.stringify(manifest, null, 2))
      // Saved data stays only when the person updates a plugin; code written by an agent never inherits what an
      // earlier version stored (tokens, history the person put there).
      const dataDir = join(dir, 'data')
      if (input.createdBy !== 'agent' && existsSync(dataDir)) cpSync(dataDir, join(staging, 'data'), { recursive: true })
      rmSync(dir, { recursive: true, force: true })
      cpSync(staging, dir, { recursive: true })
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    this.setEnabled(slug, true)
    return this.get(slug)
  }

  /**
   * Runs one plugin tool in a sandboxed Node process, two layers deep: Node's permission model (only its own
   * folder, no programs) inside the Seatbelt box (no secrets nor Faro's data, writes only in data/, never this
   * Mac's network: Faro's server and browser bridge, Proton Bridge and other local services are out of reach).
   */
  run(slug: string, tool: PluginTool, args: unknown, signal?: AbortSignal): Promise<{ text: string }> {
    const dir = join(this.dir, slug)
    mkdirSync(join(dir, 'data'), { recursive: true })
    const network = this.get(slug).network
    const nodeArgs = ['--permission', '--no-warnings', ...(network ? ['--allow-net'] : []), `--allow-fs-read=${dir}`, `--allow-fs-read=${join(this.dir, '.runner.mjs')}`, `--allow-fs-write=${join(dir, 'data')}`, join(this.dir, '.runner.mjs'), join(dir, tool.file)]
    let spec: { command: string; args: string[] }
    try {
      spec = sandboxed([process.execPath, ...nodeArgs], {
        workDir: join(dir, 'data'),
        dataDir: this.dataDir,
        network: network ? 'internet' : 'none',
        clipboard: false,
        inner: [
          { path: dir, write: false },
          { path: join(this.dir, '.runner.mjs'), write: false },
        ],
      })
    } catch (e) {
      return Promise.reject(e)
    }
    return new Promise((resolvePromise, reject) => {
      const child = spawn(spec.command, spec.args, { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: join(dir, 'data'), LANG: `${language().locale.split('-u-')[0]!.replace('-', '_')}.UTF-8` }, signal })
      let out = ''
      let err = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
      child.stdout.on('data', (d) => {
        out += d
        if (out.length > MAX_OUTPUT) child.kill('SIGKILL')
      })
      child.stderr.on('data', (d) => {
        if (err.length < 20_000) err += d
      })
      child.on('error', (e) => reject(e))
      child.on('close', () => {
        clearTimeout(timer)
        try {
          if (out.length > MAX_OUTPUT) return reject(new Error('El plugin devolvió demasiados datos'))
          const r = JSON.parse(out)
          if (!r.ok) return reject(new Error(r.error))
          const text = typeof r.out === 'string' ? r.out : JSON.stringify(r.out, null, 2)
          resolvePromise({ text: truncate(text ?? '', 12_000) })
        } catch {
          reject(new Error(truncate(err.trim() || 'El plugin no devolvió nada', 600)))
        }
      })
      child.stdin.on('error', () => undefined)
      child.stdin.end(JSON.stringify(args ?? {}))
    })
  }

  /** Instructions of enabled plugins, for the stable part of the system prompt. */
  skills(): { name: string; instructions: string }[] {
    return this.list()
      .filter((p) => p.enabled && p.instructions)
      .map((p) => ({ name: p.name, instructions: p.instructions }))
  }
}
