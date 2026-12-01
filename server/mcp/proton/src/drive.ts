import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { baseEnv, exec as defaultExec, failure, parseJsonOutput, type Exec } from './cli.ts'

/*
 * Proton Drive through the official `proton-drive` CLI (signed in once in the browser; the CLI keeps its own
 * session in the Keychain). Every call uses --json. Downloads only go to the folder the person chose in Faro,
 * never overwrite (conflicts are renamed), and are one file at a time. Uploads only take files from folders
 * the person allowed. No permanent delete, no public links.
 */

export interface DriveNode {
  name: string
  type: string
  path: string
  size: number | null
  modified: string | null
  shared: boolean
}

const ROOTS = ['/my-files', '/shared-with-me', '/photos']

/** Drive paths are POSIX, start at a known root and never climb with "..". */
export function drivePath(input: string | undefined): string {
  let p = String(input ?? '').trim().replace(/\\/g, '/')
  if (!p || p === '/') return '/my-files'
  if (!p.startsWith('/')) p = `/my-files/${p}`
  const parts = p.split('/').filter(Boolean)
  if (parts.some((s) => s === '..' || s === '.')) throw new Error('Esa ruta de Drive no es válida')
  const out = `/${parts.join('/')}`
  if (!ROOTS.some((r) => out === r || out.startsWith(`${r}/`))) throw new Error(`Las rutas de Drive empiezan por ${ROOTS.join(', ')}`)
  return out
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function nameOf(raw: any): string {
  const n = raw?.name
  if (typeof n === 'string') return n
  if (n && typeof n === 'object') return n.ok ? String(n.value ?? '') : String(n.error?.name ?? n.error ?? '')
  return ''
}

/** The CLI prints the SDK's node objects; keep a small, stable shape. */
export function normalizeNode(raw: any, parent?: string): DriveNode {
  const name = nameOf(raw) || str(raw?.uid) || '(sin nombre)'
  const base = parent ? parent.replace(/\/$/, '') : ''
  const time = (v: unknown) => {
    const s = str(v) ?? (v instanceof Date ? v.toISOString() : undefined)
    return s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null
  }
  return {
    name,
    type: String(raw?.type ?? 'file').toLowerCase(),
    path: base ? `${base}/${name}` : (str(raw?.path) ?? name),
    size: num(raw?.activeRevision?.claimedSize) ?? num(raw?.totalStorageSize) ?? num(raw?.size) ?? null,
    modified: time(raw?.modificationTime) ?? time(raw?.activeRevision?.creationTime) ?? time(raw?.creationTime),
    shared: !!raw?.isShared,
  }
}

const expand = (p: string) => (p.startsWith('~') ? join(homedir(), p.slice(1)) : p)

/** True when `path` (after resolving symlinks) is inside one of `dirs`. */
export function insideAllowed(path: string, dirs: string[]): boolean {
  if (!path || !isAbsolute(expand(path))) return false
  let real: string
  try {
    real = realpathSync(expand(path))
  } catch {
    return false
  }
  return dirs.some((d) => {
    try {
      const base = realpathSync(expand(d))
      return real === base || real.startsWith(base.endsWith(sep) ? base : base + sep)
    } catch {
      return false
    }
  })
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

export interface DriveOptions {
  bin: string
  downloads: string
  uploadDirs: string[]
  exec?: Exec
}

export class DriveCli {
  readonly bin: string
  readonly downloads: string
  readonly uploadDirs: string[]
  private exec: Exec

  constructor(o: DriveOptions) {
    this.bin = o.bin
    this.downloads = expand(o.downloads)
    this.uploadDirs = o.uploadDirs.map(expand)
    this.exec = o.exec ?? defaultExec
  }

  private async run(args: string[], timeout = 120_000): Promise<any> {
    const r = await this.exec(this.bin, [...args, '--json'], { env: baseEnv(), timeout })
    if (r.code !== 0) {
      const why = failure(r)
      if (/login first|sign ?in|not (logged|authenticated)/i.test(why)) throw new Error('Proton Drive necesita que inicies sesión otra vez desde Faro (Conexiones → Proton).')
      throw new Error(`Proton Drive: ${why}`)
    }
    return r.stdout.trim() ? parseJsonOutput(r.stdout) : null
  }

  async list(path?: string): Promise<DriveNode[]> {
    const p = drivePath(path)
    const out = await this.run(['filesystem', 'list', p])
    return (Array.isArray(out) ? out : []).map((n) => normalizeNode(n, p)).slice(0, 500)
  }

  async info(path: string): Promise<DriveNode> {
    const p = drivePath(path)
    const parent = p.slice(0, p.lastIndexOf('/')) || '/'
    return { ...normalizeNode(await this.run(['filesystem', 'info', p]), parent), path: p }
  }

  /** Walks folders breadth-first, a bounded number of them (Proton asks clients not to crawl). */
  async search(query: string, opts: { path?: string; limit?: number; maxFolders?: number } = {}): Promise<{ matches: DriveNode[]; folders: number; complete: boolean }> {
    const needle = fold(query.trim())
    if (!needle) throw new Error('Escribe qué buscar')
    const limit = Math.min(opts.limit ?? 20, 100)
    const maxFolders = opts.maxFolders ?? 40
    const queue = [drivePath(opts.path)]
    const matches: DriveNode[] = []
    let folders = 0
    while (queue.length && folders < maxFolders && matches.length < limit) {
      const dir = queue.shift()!
      folders++
      for (const n of await this.list(dir)) {
        if (fold(n.name).includes(needle)) matches.push(n)
        if (n.type === 'folder' && n.path.split('/').length < 9) queue.push(n.path)
        if (matches.length >= limit) break
      }
    }
    return { matches, folders, complete: !queue.length }
  }

  async download(path: string): Promise<{ saved_to: string; summary: unknown }> {
    const node = await this.info(path)
    if (node.type === 'folder') throw new Error('Descargo archivos de uno en uno; elige un archivo dentro de esa carpeta.')
    mkdirSync(this.downloads, { recursive: true })
    const summary = await this.run(['filesystem', 'download', node.path, this.downloads, '--file-conflict-strategy', 'rename'], 15 * 60_000)
    return { saved_to: this.downloads, summary }
  }

  async upload(localPath: string, parent?: string): Promise<{ uploaded: string; to: string; summary: unknown }> {
    const local = resolve(expand(localPath))
    if (!existsSync(local)) throw new Error('Ese archivo no existe')
    if (!insideAllowed(local, this.uploadDirs)) throw new Error(`Solo subo archivos de las carpetas que tu persona permitió: ${this.uploadDirs.join(', ')}`)
    if (!statSync(local).isFile()) throw new Error('Subo archivos de uno en uno, no carpetas')
    const to = drivePath(parent)
    const summary = await this.run(['filesystem', 'upload', local, to, '--file-conflict-strategy', 'rename'], 15 * 60_000)
    return { uploaded: local, to, summary }
  }

  async share(path: string, email: string, role: 'viewer' | 'editor' = 'viewer'): Promise<{ shared: true; path: string; with: string; role: string }> {
    const p = drivePath(path)
    const to = email.trim().toLowerCase()
    if (!EMAIL.test(to)) throw new Error('Ese correo no es válido')
    if (role !== 'viewer' && role !== 'editor') throw new Error('El permiso es viewer o editor')
    await this.run(['sharing', 'invite', p, '--user', to, '--role', role])
    return { shared: true, path: p, with: to, role }
  }
}
