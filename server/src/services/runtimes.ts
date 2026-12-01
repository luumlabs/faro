import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { bus } from '../bus.ts'
import type { Db } from '../db.ts'
import { log, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'
import { fileSha256 } from '../../mcp/proton/src/file-hash.ts'

/*
 * Runtimes that connectors need, installed by Faro itself so nobody opens a Terminal:
 *   - Node and npx: the same Node that runs this server.
 *   - uv / uvx (Python servers such as Google Workspace): one fixed version, downloaded from Astral's GitHub
 *     releases into Faro's data folder and checked against the SHA-256 this file carries, used only by Faro.
 *     A sum read from the same place as the download would only catch a broken transfer; this one also refuses a
 *     release that was replaced. Moving to a newer uv is a change here: version and both sums together.
 *     The digests of the uv and uvx inside that release, and which release it was (its archive's sum), are written
 *     in Faro's database only by that checked install, and compared before every start of a uv connector that gets
 *     keys of its own: other files in their place, or a uv from another release (an older Faro's «latest», a version
 *     this build moved past), are reinstalled over, never run with keys and never taken as the baseline. One that
 *     gets none runs the uv that is there, unless it is not this release's: then it is installed again too, and if
 *     that cannot be done now (no connection) it runs what is there, as it always did.
 */

export const UV = {
  version: '0.13.7',
  sha256: {
    'aarch64-apple-darwin': '81b811b57e4624df7ed3aac148e0359100d9962f3d9dce00aec533dc2e086731',
    'x86_64-apple-darwin': '20c47e4c1f630b8abaff8c291fa9b9aa300fef92c4fbff95adf198b55287cda7',
  },
} as const

/** Where that version's archive for this Mac lives, and the sum it must have. */
export function uvArchive(arch: string): { name: string; url: string; sha256: string; triple: keyof typeof UV.sha256 } {
  const triple = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  const name = `uv-${triple}.tar.gz`
  return { name, url: `https://github.com/astral-sh/uv/releases/download/${UV.version}/${name}`, sha256: UV.sha256[triple], triple }
}

function run(file: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { timeout, encoding: 'utf8' }, (e, out, err) => (e ? reject(new Error(err || e.message)) : resolve(out.trim()))))
}

/** The largest uv or uvx Faro reads to hash one (uv itself is a few tens of MB). */
const UV_MAX_BYTES = 256 * 1024 * 1024
const UV_BINS = ['uv', 'uvx'] as const
type UvDigests = Record<(typeof UV_BINS)[number], string>
/** What the checked install wrote down: the files' digests and the release (archive sum) they came from. */
type UvRecord = UvDigests & { release?: string }

/** SHA-256 of one file inside a .tar.gz held in memory, as tar reads it from those bytes (never from a file on disk). */
function memberSha256(archive: Buffer, member: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/tar', ['-xzOf', '-', member], { stdio: ['pipe', 'pipe', 'ignore'] })
    const hash = createHash('sha256')
    const timer = setTimeout(() => child.kill(), 60_000)
    child.stdout.on('data', (d: Buffer) => hash.update(d))
    child.on('error', () => (clearTimeout(timer), resolve(null)))
    child.on('close', (code) => (clearTimeout(timer), resolve(code === 0 ? hash.digest('hex') : null)))
    child.stdin.on('error', () => undefined)
    child.stdin.end(archive)
  })
}

export interface RuntimesOptions {
  /** Where the digests of the installed uv and uvx are kept: Faro's database, closed to the terminal. */
  db?: Pick<Db, 'setting' | 'setSetting'>
  /** The uv release to install (a test's own archive). */
  archive?: typeof uvArchive
}

export class Runtimes {
  private dir: string
  /** Faro's data folder: connectors run in a box inside it (sandbox/mcp/<id>) and never read the rest. */
  readonly dataDir: string
  private installing = new Map<string, Promise<string>>()
  private db?: Pick<Db, 'setting' | 'setSetting'>
  private archive: typeof uvArchive
  /** Without a database (tests), the digests live as long as this process. */
  private uvRecord: UvRecord | null = null

  constructor(dataDir: string, opts: RuntimesOptions = {}) {
    this.dataDir = dataDir
    this.dir = join(dataDir, 'runtimes')
    this.db = opts.db
    this.archive = opts.archive ?? uvArchive
  }

  /** Where Faro keeps the runtimes it installs; connectors may read (and run) them, never change them. */
  get runtimesDir() {
    return this.dir
  }

  /**
   * PATH for connector processes: this Node first, then the usual system folders, and Faro's uv last. Programs that
   * start with `#!/usr/bin/env node` look `node` up here with the connector's keys in their environment, so a
   * folder that only has to be readable and runnable must not come before the real Node.
   */
  path(): string {
    return [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', join(this.dir, 'uv')].join(':')
  }

  status() {
    return { node: process.version, npx: existsSync(join(dirname(process.execPath), 'npx')), uv: existsSync(join(this.dir, 'uv', 'uvx')) }
  }

  /** Connectors that ship inside Faro (server/mcp/<name>/dist/index.mjs), run with this Node. */
  bundled(name: string): string {
    if (!/^[a-z0-9-]+$/.test(name)) throw new UserError(say('runtimes.conectorInternoDesconocido'))
    for (const root of [resolve(import.meta.dirname, '../../mcp'), resolve(import.meta.dirname, '../mcp')]) {
      const file = join(root, name, 'dist', 'index.mjs')
      if (existsSync(file)) return file
    }
    throw new UserError(say('runtimes.elConectorInternoNameNoEsta', { name }))
  }

  /**
   * The command and arguments to spawn: `faro:<name>` is a bundled connector; npx/uvx resolve to full paths.
   * `keys`: the process gets secrets of its own (resolve).
   */
  async command(command: string, args: string[], opts: { keys?: boolean } = {}): Promise<{ command: string; args: string[] }> {
    if (command.startsWith('faro:')) return { command: process.execPath, args: [this.bundled(command.slice(5)), ...args] }
    return { command: await this.resolve(command, opts), args }
  }

  /**
   * Turns a catalog command into an absolute path, installing what is missing. `keys: false`: the process gets no
   * secrets of its own, so uv runs as it is, unchecked (its digests guard the keys a connector is given).
   */
  async resolve(command: string, { keys = true }: { keys?: boolean } = {}): Promise<string> {
    if (command === 'node') return process.execPath
    if (command === 'npx' || command === 'npm') {
      const p = join(dirname(process.execPath), command)
      if (existsSync(p)) return p
      return command
    }
    if (command === 'uvx' || command === 'uv') return join(await this.ensureUv(keys), command)
    return command
  }

  private async ensureUv(keys: boolean): Promise<string> {
    const target = join(this.dir, 'uv')
    if (!existsSync(join(target, 'uvx'))) return this.installOnce(target)
    if (!keys) {
      // Run as it is, unless it is not this release's (a uv from before the pin, or a version this build moved past):
      // that one is installed again, and only if that fails does the keyless connector run what is there.
      if (this.recordedUv()?.release === this.release()) return target
      try {
        return await this.installOnce(target)
      } catch (e: any) {
        log.warn(`uv: runtimes/uv is not this release's and could not be installed again (${String(e?.message ?? e).slice(0, 120)}); a connector without keys runs it as it is`)
        return target
      }
    }
    if (this.uvIntact(target)) return target
    log.warn("uv: runtimes/uv is not the release Faro installed; installing it again instead of running it")
    try {
      return await this.installOnce(target)
    } catch (e: any) {
      throw new UserError(say('runtimes.uvCambioSinReinstalar', { error: e instanceof UserError ? e.message : String(e?.message ?? e).slice(0, 200) }))
    }
  }

  private installOnce(target: string): Promise<string> {
    let p = this.installing.get('uv')
    if (!p) {
      p = this.installUv(target).finally(() => this.installing.delete('uv'))
      this.installing.set('uv', p)
    }
    return p
  }

  private uvDigests(target: string): UvDigests | null {
    const uv = fileSha256(join(target, 'uv'), UV_MAX_BYTES)
    const uvx = fileSha256(join(target, 'uvx'), UV_MAX_BYTES)
    return uv && uvx ? { uv, uvx } : null
  }

  private recordedUv(): UvRecord | null {
    const r = this.db ? this.db.setting<Partial<UvRecord> | null>('runtimes.uv', null) : this.uvRecord
    return r?.uv && r.uvx ? { uv: r.uv, uvx: r.uvx, ...(typeof r.release === 'string' ? { release: r.release } : {}) } : null
  }

  private recordUv(d: UvRecord) {
    if (this.db) this.db.setSetting('runtimes.uv', d)
    else this.uvRecord = d
  }

  /** The release this build installs: its archive's sum, which Faro carries. */
  private release(): string {
    return this.archive(process.arch).sha256
  }

  /** uv and uvx are the files this build's checked install put there, and nothing else is trusted. */
  private uvIntact(target: string): boolean {
    const recorded = this.recordedUv()
    if (!recorded || recorded.release !== this.release()) return false
    const now = this.uvDigests(target)
    return !!now && UV_BINS.every((b) => now[b] === recorded[b])
  }

  private async installUv(target: string): Promise<string> {
    if (process.platform !== 'darwin') throw new UserError(say('runtimes.laInstalacionAutomaticaDeUv'))
    const { name, url, sha256: expected, triple } = this.archive(process.arch)
    bus.publish({ type: 'runtime.installing', runtime: 'uv' } as any)
    log.info('installing uv for Python connectors…')
    const archive = await fetch(url, { signal: AbortSignal.timeout(120_000) }).catch(() => undefined)
    if (!archive?.ok) throw new UserError(say('runtimes.noPudeDescargarUvNecesario'))
    const data = Buffer.from(await archive.arrayBuffer())
    if (createHash('sha256').update(data).digest('hex') !== expected) throw new UserError(say('runtimes.laDescargaDeUvNoCoincideCon'))
    // What the checked release holds, read from its bytes: the files put in place must be these.
    const [uvSum, uvxSum] = [await memberSha256(data, `uv-${triple}/uv`), await memberSha256(data, `uv-${triple}/uvx`)]
    if (!uvSum || !uvxSum) throw new UserError(say('runtimes.elPaqueteDeUvNoTraeLo'))
    const want: UvDigests = { uv: uvSum, uvx: uvxSum }
    const staging = join(this.dir, '.uv-staging')
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    const file = join(staging, name)
    writeFileSync(file, data)
    await run('/usr/bin/tar', ['-xzf', file, '-C', staging])
    const unpacked = join(staging, `uv-${triple}`)
    for (const bin of ['uv', 'uvx']) {
      if (!existsSync(join(unpacked, bin))) throw new UserError(say('runtimes.elPaqueteDeUvNoTraeLo'))
      chmodSync(join(unpacked, bin), 0o755)
    }
    rmSync(target, { recursive: true, force: true })
    mkdirSync(this.dir, { recursive: true })
    renameSync(unpacked, target)
    rmSync(staging, { recursive: true, force: true })
    const placed = this.uvDigests(target)
    if (!placed || UV_BINS.some((b) => placed[b] !== want[b])) {
      rmSync(target, { recursive: true, force: true })
      throw new UserError(say('runtimes.elPaqueteDeUvNoTraeLo'))
    }
    this.recordUv({ ...want, release: expected })
    log.info(`uv installed: ${await run(join(target, 'uv'), ['--version']).catch(() => '?')}`)
    bus.publish({ type: 'runtime.installed', runtime: 'uv' } as any)
    return target
  }
}
