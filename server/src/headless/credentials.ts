import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { constants, closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import type { SecretStore } from '../secret-store.ts'
import { xdgDirectory } from '../host-paths.ts'

export function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error(`Faro requires an owner-only directory (0700): ${path}`)
  }
  return realpathSync(path)
}

function syncDirectory(path: string) {
  const dir = openSync(path, 'r')
  try { fsyncSync(dir) } finally { closeSync(dir) }
}

// A crash can leave both names of provisionKey's single inode in the private key directory.
function removeInterruptedStage(parent: string, key: Stats) {
  for (const name of readdirSync(parent)) {
    if (!/^\.server-key-[a-f0-9]{24}$/.test(name)) continue
    const path = join(parent, name)
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (entry?.dev === key.dev && entry.ino === key.ino) {
      rmSync(path, { force: true })
      syncDirectory(parent)
      return
    }
  }
}

function readKey(file: string, managed: boolean): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    let stat = fstatSync(fd)
    if (managed && stat.nlink === 2 && stat.uid === process.getuid?.() && stat.isFile() && stat.size === 32 && !(stat.mode & 0o077)) {
      removeInterruptedStage(dirname(file), stat)
      stat = fstatSync(fd)
    }
    if (!stat.isFile() || stat.size !== 32 || stat.nlink !== 1 || (stat.mode & 0o077) || (stat.uid !== 0 && stat.uid !== process.getuid?.())) {
      throw new Error('The Faro server key must be a private 32-byte file owned by the service account or root.')
    }
    const key = readFileSync(fd)
    if (key.length !== 32) throw new Error('The Faro server key must contain exactly 32 bytes.')
    return key
  } finally { closeSync(fd) }
}

/** Publish a complete key once. Concurrent initializations must use the winning key. */
function provisionKey(file: string) {
  const parent = privateDirectory(dirname(file))
  const tmp = join(parent, '.server-key-' + randomBytes(12).toString('hex'))
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, randomBytes(32))
    fsyncSync(fd)
    try { linkSync(tmp, file) } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    syncDirectory(parent)
  } finally {
    closeSync(fd)
    // A concurrent reader may already have finished this publication.
    rmSync(tmp, { force: true })
  }
}

/** The lookup token hides names as well as values. Binding it to the ciphertext prevents swapping entries. */
export class ServerCredentials implements SecretStore {
  private db: DatabaseSync
  private encryption: Buffer
  private lookup: Buffer

  constructor(dataDir: string, env = process.env) {
    const data = privateDirectory(dataDir)
    const file = join(data, 'server-secrets.sqlite')
    const existing = lstatSync(file, { throwIfNoEntry: false })
    if (existing && (!existing.isFile() || existing.uid !== process.getuid?.() || (existing.mode & 0o077) || existing.nlink !== 1)) {
      throw new Error('Invalid Faro server credential database permissions or file type.')
    }
    if (existsSync(join(data, 'secrets.dev.json'))) throw new Error('This directory contains a development credential store. Use a separate server data directory.')
    const configured = env.FARO_SERVER_KEY_FILE
    const keyFile = configured ?? join(xdgDirectory(env.XDG_CONFIG_HOME, join(homedir(), '.config')), 'faro', 'server.key')
    if (!isAbsolute(keyFile)) throw new Error('FARO_SERVER_KEY_FILE must be absolute.')
    const parent = configured ? realpathSync(dirname(keyFile)) : privateDirectory(dirname(keyFile))
    const location = relative(data, join(parent, basename(keyFile)))
    if (!location.startsWith('..' + sep) && location !== '..') throw new Error('Store the Faro server key outside its data directory.')
    if (!configured && !existing && !existsSync(keyFile)) provisionKey(keyFile)
    const key = readKey(keyFile, !configured)
    this.encryption = Buffer.from(hkdfSync('sha256', key, '', 'faro-credentials-encryption-v1', 32))
    this.lookup = Buffer.from(hkdfSync('sha256', key, '', 'faro-credentials-index-v1', 32))
    key.fill(0)
    // Create privately even when used outside the service entry point.
    closeSync(openSync(file, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR, 0o600))
    this.db = new DatabaseSync(file, { timeout: 5000 })
    try {
      this.db.exec('BEGIN IMMEDIATE')
      if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get()) {
        if (existing && existing.size !== 0) throw new Error('Unrecognized Faro credential database.')
        this.db.exec('CREATE TABLE entries (id TEXT PRIMARY KEY, payload BLOB NOT NULL) WITHOUT ROWID')
        this.write('key-check', 'Faro server credentials v1')
      }
      if (this.read('key-check') !== 'Faro server credentials v1') throw new Error('Incorrect Faro server credential key.')
      this.db.exec('COMMIT')
    } catch (err) { this.close(); throw err }
  }

  private id(name: string) { return createHmac('sha256', this.lookup).update(name).digest('hex') }
  private write(id: string, value: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.encryption, nonce)
    cipher.setAAD(Buffer.from(id))
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    this.db.prepare('INSERT OR REPLACE INTO entries VALUES (?, ?)').run(id, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]))
  }
  private read(id: string): string | undefined {
    const row = this.db.prepare('SELECT payload FROM entries WHERE id = ?').get(id)
    if (!row) return undefined
    const payload = Buffer.from(row.payload as Uint8Array)
    const cipher = createDecipheriv('aes-256-gcm', this.encryption, payload.subarray(0, 12))
    cipher.setAAD(Buffer.from(id))
    cipher.setAuthTag(payload.subarray(12, 28))
    return Buffer.concat([cipher.update(payload.subarray(28)), cipher.final()]).toString('utf8')
  }
  async get(name: string) { return this.read(this.id(name)) }
  async set(name: string, value: string) { this.write(this.id(name), value) }
  async delete(name: string) { this.db.prepare('DELETE FROM entries WHERE id = ?').run(this.id(name)) }
  close() { this.db.close(); this.encryption.fill(0); this.lookup.fill(0) }
}
