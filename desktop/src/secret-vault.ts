import { t } from './i18n/index.ts'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { readPlainBytes, writeFileReplacing } from './safe-write.ts'

/*
 * Faro's secrets (saved passwords and cards, provider API keys, Proton and OAuth tokens), kept by the main process.
 *
 * They live in one file in the data folder, encrypted as a whole with a key that macOS keeps in the Keychain for
 * Faro's own signed code (Electron safeStorage: the «Faro Safe Storage» item, whose access list is Faro's designated
 * requirement). Another program of the person can copy the file but cannot decrypt it without a Keychain prompt
 * naming it; Faro itself reads it with no prompt, and updates signed the same way keep that access. The server asks
 * for each secret over its IPC channel (server/src/secrets.ts); nothing else can.
 *
 * Before this, the server kept each secret as base64 chunks in login-Keychain items created by /usr/bin/security
 * (service «Faro», accounts «<name>#0…», «<name>#n»), which any program could read with that same tool and no prompt.
 * open() moves them here: read every old item, write the new store, read it back and compare. The old items are then
 * kept for LEGACY_KEEP_MS, so the previous Faro still finds them if the person has to go back to it, and deleted on
 * the first start after that. Meanwhile:
 *   - nothing reads them on a normal start (everything in them is already here);
 *   - a secret changed or deleted here loses its old copy at once, so an old value never comes back over a new one;
 *   - a secret already here is never copied again from them; only names the store lacks are moved.
 * Interrupted anywhere, the next start picks up where it was. Until the first move is complete, a secret the store
 * lacks is also looked up in the old items (and moved then).
 *
 * No Electron import here: the desktop tests run it with a stand-in cipher and a throwaway keychain.
 */

/** How long the old Keychain items are kept after the first verified move, for going back to the previous Faro. */
export const LEGACY_KEEP_MS = 72 * 60 * 60 * 1000

/** Encryption with a key only Faro can use (main.ts: safeStorage's async API). */
export interface Cipher {
  available(): Promise<boolean>
  encrypt(plain: string): Promise<Buffer>
  /** `stale`: the key was rotated; the caller writes the data again. */
  decrypt(data: Buffer): Promise<{ text: string; stale?: boolean }>
}

export type LegacyRead = { status: 'found'; value: string } | { status: 'absent' } | { status: 'error'; message: string }

/** The old store, read only to move what it holds. */
export interface LegacySource {
  /**
   * The secret names it holds, and whether that list is known to be complete (only then is the move marked done);
   * null when nothing could be listed.
   */
  names(): Promise<{ names: string[]; complete: boolean } | null>
  read(name: string): Promise<LegacyRead>
  /** Deletes every item of that secret; true when none is left. */
  remove(name: string): Promise<boolean>
}

export class SecretsUnavailable extends Error {}

interface Meta {
  /** Explicit deletions take precedence over older stores and legacy copies. */
  deleted?: string[]
  /** When every old item was moved here and checked (ms since the epoch): the rollback window starts. */
  movedAt?: number
  /** The window is over and every old item is deleted. */
  legacyDone?: boolean
}

interface Stored extends Meta {
  v: 1
  items: Record<string, string>
}

export interface VaultOptions {
  file: string
  cipher: Cipher
  legacy?: LegacySource
  /** Old development builds shared the installed data directory and left this plaintext file. */
  plaintextFile?: string
  onPlaintextPending?: () => void
  log?: (message: string) => void
  /** The store did not decrypt on this start and was set aside (key changed, damaged file): she must be told, the secrets are gone from Faro's view until it is read again. */
  onUnreadable?: () => void
  /** The clock (tests move it past the rollback window). */
  now?: () => number
}

export class SecretVault {
  private items = new Map<string, string>()
  private meta: Meta = {}
  private deletedHashes = new Set<string>()
  private opening?: Promise<void>
  private queue: Promise<unknown> = Promise.resolve()
  private o: VaultOptions

  constructor(o: VaultOptions) {
    this.o = o
  }

  private deletionHash(name: string) { return createHash('sha256').update(name).digest('hex') }

  private wasDeleted(name: string) { return this.deletedHashes.has(this.deletionHash(name)) || !!this.meta.deleted?.includes(name) }

  private recordDeletion(name: string) {
    // No values or names here: the tombstone must also survive a return to the earlier encryption key.
    this.writeTombstones(new Set(this.deletedHashes).add(this.deletionHash(name)))
  }

  /** The deletion record, written so that a power cut never leaves it empty or half-written (load reads it on every start). */
  private writeTombstones(next: Set<string>) {
    mkdirSync(dirname(this.o.file), { recursive: true, mode: 0o700 })
    writeFileReplacing(`${this.o.file}.deleted`, JSON.stringify([...next]), 0o600, { durable: true })
    this.deletedHashes = next
  }

  /**
   * The deletion record as it is on disk. One that cannot be read (cut short by a crash from an older Faro, damaged)
   * never keeps the store from opening: it is set aside and load() writes it again from the deletions the store
   * itself lists.
   */
  private readTombstones(): boolean {
    const file = `${this.o.file}.deleted`
    const raw = readPlainBytes(file)
    if (!raw) return true
    try {
      const hashes: unknown = JSON.parse(raw.toString('utf8'))
      if (!Array.isArray(hashes) || hashes.some(h => typeof h !== 'string' || !/^[a-f0-9]{64}$/.test(h))) throw new Error('formato desconocido')
      this.deletedHashes = new Set(hashes)
      return true
    } catch {
      const aside = `${file}.unreadable-${Date.now()}`
      try {
        renameSync(file, aside)
      } catch {}
      this.log(`secretos: el registro de borrados no se pudo leer; apartado en ${aside} y rehecho desde el almacén`)
      return false
    }
  }

  private log(m: string) {
    try {
      this.o.log?.(m)
    } catch {}
  }

  private now() {
    return (this.o.now ?? Date.now)()
  }

  /** One operation at a time: the store, its file and the old items always change in a known order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** Loads the store and moves (or, after the window, deletes) the old Keychain items. After a failure the next call tries again. */
  open(): Promise<void> {
    this.opening ??= this.serial(async () => {
      await this.load()
      await this.importPlaintext()
      await this.migrate()
    }).catch((e) => {
      this.opening = undefined
      throw e
    })
    return this.opening
  }

  /** Every old item is gone (for tests and the log). */
  get migrated() {
    return this.meta.legacyDone === true
  }

  /** When the first complete move was checked; undefined until then. */
  get movedAt() {
    return this.meta.movedAt
  }

  /** The old items still exist and may hold something new: until the first move is complete, or after it until deleted. */
  private get legacyOpen() {
    return !!this.o.legacy && this.meta.legacyDone !== true
  }

  async get(name: string): Promise<string | undefined> {
    await this.open()
    return this.serial(async () => {
      if (this.items.has(name)) return this.items.get(name)
      if (this.wasDeleted(name)) return undefined
      // Only while the first move is incomplete: after it, everything the old items held is already here.
      const legacy = this.o.legacy
      if (!legacy || !this.legacyOpen || this.meta.movedAt !== undefined) return undefined
      const r = await legacy.read(name)
      if (r.status !== 'found') return undefined
      const next = new Map(this.items).set(name, r.value)
      await this.write(next)
      this.items = next
      // The old copy stays for the rollback window, like the rest.
      return r.value
    })
  }

  async set(name: string, value: string): Promise<void> {
    await this.open()
    return this.serial(async () => {
      const next = new Map(this.items).set(name, value)
      const meta = { ...this.meta, deleted: this.meta.deleted?.filter(k => k !== name) }
      await this.write(next, meta)
      this.items = next
      this.meta = meta
      // Explicit recreation supersedes a deletion, and must remain recoverable from future aside copies.
      const deleted = new Set(this.deletedHashes)
      if (deleted.delete(this.deletionHash(name))) this.writeTombstones(deleted)
      // An old copy must never come back over the new value: that one goes now, window or not.
      if (this.legacyOpen) await this.o.legacy?.remove(name).catch(() => false)
    })
  }

  /**
   * `superseded`: the name is never read again (an older generation of a session the caller replaced), so it needs no
   * tombstone; a copy brought back from an old store would never be used. Without this, a session refreshed every
   * hour would rewrite the deletion record and grow it, and the store's own list, forever.
   */
  async delete(name: string, o: { superseded?: boolean } = {}): Promise<void> {
    await this.open()
    return this.serial(async () => {
      if (!o.superseded) this.recordDeletion(name)
      const next = new Map(this.items)
      next.delete(name)
      const meta = o.superseded ? this.meta : { ...this.meta, deleted: [...new Set([...(this.meta.deleted ?? []), name])] }
      await this.write(next, meta)
      this.items = next
      this.meta = meta
      if (this.legacyOpen) await this.o.legacy?.remove(name).catch(() => false)
    })
  }

  private async load() {
    const { cipher } = this.o
    if (!(await cipher.available().catch(() => false))) throw new SecretsUnavailable('No pude abrir los secretos de Faro: el llavero de la Mac no está disponible')
    this.items = new Map()
    this.meta = {}
    this.deletedHashes = new Set()
    const tombstonesRead = this.readTombstones()
    await this.loadStore()
    // Rebuilt from the names the store lists as deleted (the same names, kept inside the encryption).
    if (!tombstonesRead) {
      try {
        this.writeTombstones(new Set((this.meta.deleted ?? []).map(n => this.deletionHash(n))))
      } catch (e) {
        this.log(`secretos: no pude rehacer el registro de borrados (${(e as Error).message})`)
      }
    }
  }

  private async loadStore() {
    const { file, cipher } = this.o
    if (!existsSync(file)) return void (await this.recoverAside())
    let data: Stored
    let stale = false
    let raw: Buffer
    try {
      raw = readFileSync(file)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      // Transient filesystem/descriptor contention must not rename or discard the encrypted store.
      if (code === 'EBUSY' || code === 'EAGAIN' || code === 'EMFILE' || code === 'ENFILE' || code === 'EINTR') {
        throw new SecretsUnavailable(t('main.secretosTemporalmente', { code }))
      }
      throw e
    }
    try {
      const r = await cipher.decrypt(raw)
      stale = !!r.stale
      data = JSON.parse(r.text)
      if (data?.v !== 1 || !data.items || typeof data.items !== 'object') throw new Error('formato desconocido')
    } catch (e) {
      if (e instanceof SecretsUnavailable) throw e
      // If the Keychain became locked/unavailable mid-decrypt, leave secrets.enc untouched and retry later.
      if (!(await cipher.available().catch(() => false))) {
        throw new SecretsUnavailable('No pude abrir los secretos de Faro: el llavero de la Mac no está disponible')
      }
      // Another key or a damaged file: kept aside, never written over, and Faro starts with an empty store.
      const aside = `${file}.unreadable-${Date.now()}`
      try {
        renameSync(file, aside)
      } catch {}
      // Never the error's text: JSON.parse quotes the decrypted input.
      this.log(`secretos: el almacén no se pudo ${e instanceof SyntaxError ? 'leer' : 'descifrar'}; apartado en ${aside}`)
      // Faro goes on with an empty store and says so; every later start reads the aside copy again (recoverAside).
      try {
        this.o.onUnreadable?.()
      } catch {}
      // An earlier copy may open with this start's key even though the current file did not.
      return void (await this.recoverAside())
    }
    for (const [k, v] of Object.entries(data.items)) if (typeof v === 'string') this.items.set(k, v)
    this.meta = { deleted: Array.isArray(data.deleted) ? data.deleted.filter(k => typeof k === 'string') : [], ...(Number.isFinite(data.movedAt) ? { movedAt: data.movedAt } : {}), ...(data.legacyDone === true ? { legacyDone: true } : {}) }
    if (stale) await this.write(this.items)
    // A copy set aside by an earlier start whose key is back (the Keychain item restored) is merged in.
    await this.recoverAside()
  }

  /**
   * A store that did not decrypt is set aside (load), not lost: when a later start opens it with the key it has then
   * (the «Faro Safe Storage» item came back from a restore, a transient failure passed), what it held returns. The
   * newest copies are tried first and what the store holds now wins over them; a copy is deleted only once its
   * secrets are written and read back. Only runs where a failure left a copy: nothing is read otherwise, and a
   * copy that still does not open is left as it is. Never throws.
   */
  private async recoverAside() {
    const { file, cipher } = this.o
    try {
      const prefix = `${basename(file)}.unreadable-`
      const dir = dirname(file)
      const copies = readdirSync(dir)
        .filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)))
        .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))
        .slice(0, 5)
      if (!copies.length) return
      const next = new Map(this.items)
      let meta = this.meta
      const deleted = new Set(meta.deleted ?? [])
      const used: string[] = []
      for (const name of copies) {
        try {
          const blob = readPlainBytes(join(dir, name))
          if (!blob) continue
          const data = JSON.parse((await cipher.decrypt(blob)).text) as Stored
          if (data?.v !== 1 || !data.items || typeof data.items !== 'object') continue
          for (const k of Array.isArray(data.deleted) ? data.deleted : []) if (typeof k === 'string' && !next.has(k)) deleted.add(k)
          for (const [k, v] of Object.entries(data.items)) if (typeof v === 'string' && !next.has(k) && !deleted.has(k) && !this.deletedHashes.has(this.deletionHash(k))) next.set(k, v)
          if (meta.movedAt === undefined && !meta.legacyDone) meta = { ...(Number.isFinite(data.movedAt) ? { movedAt: data.movedAt } : {}), ...(data.legacyDone === true ? { legacyDone: true } : {}) }
          used.push(name)
        } catch {
          // Still not readable with this start's key: it stays where it is.
        }
      }
      if (!used.length) return
      meta = { ...meta, deleted: [...deleted] }
      await this.write(next, meta)
      this.items = next
      this.meta = meta
      for (const name of used) rmSync(join(dir, name), { force: true })
      this.log(`secretos: recuperé los secretos de ${used.length} almacén(es) apartado(s) antes`)
    } catch (e) {
      this.log(`secretos: no pude recuperar el almacén apartado (${(e as Error).message})`)
    }
  }

  /** Import once, preserve encrypted values/deletions, verify the durable write, then remove plaintext. */
  private async importPlaintext() {
    const file = this.o.plaintextFile
    if (!file || !existsSync(file)) return
    try {
      const raw = readPlainBytes(file)
      if (!raw) throw new Error('PLAINTEXT_FILE_NOT_REGULAR')
      const data: unknown = JSON.parse(raw.toString('utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.values(data).some(v => typeof v !== 'string')) throw new Error('invalid format')
      const next = new Map(this.items)
      for (const [name, value] of Object.entries(data)) if (!next.has(name) && !this.wasDeleted(name)) next.set(name, value as string)
      await this.write(next)
      this.items = next
      // A developer process from before profile isolation may still have written meanwhile. Never delete that update.
      const current = readPlainBytes(file)
      if (!current?.equals(raw)) throw new Error('file changed')
      rmSync(file)
      this.log(t('main.secretosDesarrolloTrasladados'))
    } catch {
      this.log(t('main.secretosDesarrolloCuerpo'))
      try { this.o.onPlaintextPending?.() } catch {}
    }
  }

  /** Moves what the old Keychain items hold, and deletes them once the window is over. Never throws: what is left is retried on the next start. */
  private async migrate() {
    const legacy = this.o.legacy
    if (!legacy || this.meta.legacyDone) return
    const now = this.now()
    const { movedAt } = this.meta
    // Inside the rollback window a start reads nothing from the old items: all they held is already here.
    if (movedAt !== undefined && now - movedAt < LEGACY_KEEP_MS) return
    try {
      const listed = await legacy.names().catch(() => null)
      if (listed === null) {
        this.log('secretos: no pude listar los secretos antiguos del llavero; se moverán cuando se pidan')
        return
      }
      const next = new Map(this.items)
      const moved: string[] = []
      const unread = new Set<string>()
      for (const name of listed.names) {
        // Already here: never copied again (the value here is the newer one).
        if (next.has(name) || this.wasDeleted(name)) continue
        const r = await legacy.read(name)
        if (r.status === 'found') {
          next.set(name, r.value)
          moved.push(name)
        } else if (r.status === 'error') unread.add(name)
        // 'absent': pieces of an interrupted old write, nothing usable to move.
      }
      const complete = listed.complete && unread.size === 0

      if (movedAt === undefined) {
        if (complete && listed.names.length === 0) {
          // The old store never held anything: nothing to keep for a rollback.
          await this.write(next, { ...this.meta, legacyDone: true })
          this.items = next
          this.meta = { ...this.meta, legacyDone: true }
          return
        }
        // The first move: the copies are written and checked here; the old items stay for the rollback window.
        if (moved.length || complete) {
          const meta: Meta = complete ? { ...this.meta, movedAt: now } : this.meta
          await this.write(next, meta)
          this.items = next
          this.meta = meta
        }
        this.log(`secretos: ${moved.length} movidos al almacén cifrado${complete ? `; los del llavero antiguo se borran en ${LEGACY_KEEP_MS / 3_600_000} h` : `, ${unread.size + (listed.complete ? 0 : 1)} pendientes`}`)
        return
      }

      // The window is over. Whatever the old items gained meanwhile (the previous Faro, if the person went back to
      // it) moves first; then every old item goes.
      if (moved.length) {
        await this.write(next)
        this.items = next
      }
      let left = unread.size + (listed.complete ? 0 : 1)
      for (const name of listed.names) {
        if (unread.has(name)) continue
        if (!(await legacy.remove(name).catch(() => false))) left++
      }
      if (left === 0) {
        await this.write(this.items, { ...this.meta, legacyDone: true })
        this.meta = { ...this.meta, legacyDone: true }
      }
      this.log(`secretos: ${listed.names.length - unread.size} secretos antiguos borrados del llavero${moved.length ? ` (${moved.length} nuevos movidos antes)` : ''}${left ? `, ${left} pendientes` : ''}`)
    } catch (e) {
      this.log(`secretos: el traslado desde el llavero quedó a medias (${(e as Error).message}); se reintentará`)
    }
  }

  /**
   * Writes the store atomically: the new file is read back from disk and must decrypt to exactly what was meant
   * before it replaces the old one, so a failed check changes nothing.
   */
  private async write(items: Map<string, string>, meta: Meta = this.meta) {
    const { file, cipher } = this.o
    const data: Stored = { v: 1, items: Object.fromEntries(items), ...meta }
    const plain = JSON.stringify(data)
    const blob = await cipher.encrypt(plain)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.tmp`
    rmSync(tmp, { force: true })
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      writeSync(fd, blob)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    const back = await cipher.decrypt(readFileSync(tmp)).catch(() => ({ text: '' }))
    if (back.text !== plain) {
      rmSync(tmp, { force: true })
      throw new Error('El almacén de secretos no se pudo comprobar después de escribirlo')
    }
    renameSync(tmp, file)
    try {
      const dir = openSync(dirname(file), 'r')
      try {
        fsyncSync(dir)
      } finally {
        closeSync(dir)
      }
    } catch {}
  }
}

// ── The old store: login-Keychain items created by /usr/bin/security ────────────────────────────────────────────

export type SecurityRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

const runSecurity: SecurityRunner = (args) =>
  new Promise((resolve) => {
    execFile('/usr/bin/security', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as any).code ?? 1) || 1 : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })

/** errSecItemNotFound, as `security` reports it. */
const NOT_FOUND = 44
const ACCOUNT = /^(.+)#(n|\d+)$/

/**
 * The secret names in `security dump-keychain` output (attributes only: listing them needs no prompt and reads no
 * value) for one service, with the accounts each one has.
 */
export function parseDump(text: string, service = 'Faro'): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const quoted = (line: string) => {
    const m = /<blob>=(?:0x[0-9A-Fa-f]+\s+)?"(.*)"\s*$/.exec(line)
    return m ? m[1]! : undefined
  }
  let cls = ''
  let svce: string | undefined
  let acct: string | undefined
  const flush = () => {
    if (cls === 'genp' && svce === service && acct !== undefined) {
      const m = ACCOUNT.exec(acct)
      if (m) {
        const set = found.get(m[1]!) ?? new Set<string>()
        set.add(acct)
        found.set(m[1]!, set)
      }
    }
    cls = ''
    svce = undefined
    acct = undefined
  }
  for (const line of text.split('\n')) {
    if (line.startsWith('keychain: ')) {
      flush()
      continue
    }
    const c = /^class: "?([^"]+)"?\s*$/.exec(line)
    if (c) cls = c[1]!
    else if (/^\s+"svce"<blob>=/.test(line)) svce = quoted(line)
    else if (/^\s+"acct"<blob>=/.test(line)) acct = quoted(line)
  }
  flush()
  return found
}

/** Reads and deletes the old items through /usr/bin/security, which created them (so this asks nothing). */
export class LegacyKeychain implements LegacySource {
  private accounts = new Map<string, Set<string>>()
  private run: SecurityRunner
  private service: string
  /** A specific keychain file (the tests' throwaway one); by default the login keychain. */
  private keychain: string[]

  constructor(o: { run?: SecurityRunner; keychain?: string; service?: string } = {}) {
    this.run = o.run ?? runSecurity
    this.service = o.service ?? 'Faro'
    this.keychain = o.keychain ? [o.keychain] : []
  }

  async names(): Promise<{ names: string[]; complete: boolean } | null> {
    const r = await this.run(['dump-keychain', ...this.keychain])
    // A dump that ended in an error may have stopped part way: what it shows is moved, the rest waits.
    if (r.code !== 0 && !r.stdout.trim()) return null
    this.accounts = parseDump(r.stdout, this.service)
    return { names: [...this.accounts.keys()], complete: r.code === 0 }
  }

  private async account(acct: string): Promise<{ status: 'found'; value: string } | { status: 'absent' } | { status: 'error'; message: string }> {
    const r = await this.run(['find-generic-password', '-s', this.service, '-a', acct, '-w', ...this.keychain])
    if (r.code === NOT_FOUND) return { status: 'absent' }
    if (r.code !== 0) return { status: 'error', message: `security ${r.code}` }
    return { status: 'found', value: r.stdout.replace(/\n$/, '') }
  }

  /** The old format: base64 split into chunks «<name>#0…», and their count in «<name>#n». */
  async read(name: string): Promise<LegacyRead> {
    const n = await this.account(`${name}#n`)
    if (n.status !== 'found') return n
    const count = Number(n.value)
    if (!Number.isInteger(count) || count <= 0 || count > 10_000) return { status: 'absent' }
    const parts: string[] = []
    for (let i = 0; i < count; i++) {
      const part = await this.account(`${name}#${i}`)
      if (part.status !== 'found') return part
      parts.push(part.value)
    }
    return { status: 'found', value: Buffer.from(parts.join(''), 'base64').toString('utf8') }
  }

  async remove(name: string): Promise<boolean> {
    const accounts = new Set(this.accounts.get(name) ?? [])
    const n = await this.account(`${name}#n`)
    if (n.status === 'error') return false
    if (n.status === 'found') {
      const count = Number(n.value)
      if (Number.isInteger(count) && count > 0 && count <= 10_000) for (let i = 0; i < count; i++) accounts.add(`${name}#${i}`)
    }
    // The count goes last, so a removal cut short still shows what is left.
    accounts.delete(`${name}#n`)
    let ok = true
    for (const acct of [...accounts, `${name}#n`]) {
      const r = await this.run(['delete-generic-password', '-s', this.service, '-a', acct, ...this.keychain])
      if (r.code !== 0 && r.code !== NOT_FOUND) ok = false
    }
    if (ok) this.accounts.delete(name)
    return ok
  }
}
