import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { log } from './util.ts'
import type { SecretStore } from './secret-store.ts'
export type { SecretStore } from './secret-store.ts'

/*
 * Secret storage (saved passwords and cards, provider API keys, Proton and OAuth tokens).
 *
 * In the Mac app the secrets never touch this process's disk: Faro's main process keeps them in a store encrypted with
 * a key that only Faro's own signed code can read from the Keychain (Electron safeStorage; desktop/src/secret-vault.ts),
 * and this server asks for each one over the IPC channel it was started with (FARO_SECRETS=ipc, set by the desktop).
 * Nothing here runs /usr/bin/security any more: items it created could be read by any program of the person without
 * a prompt. The desktop moves those old items into the new store once, then deletes them.
 *
 * Without the desktop (tests, `npm run dev -w server`, the unpackaged app) secrets go to a 0600 JSON file in the data
 * dir (FARO_SECRETS=file, or by default): development only, never the person's real secrets.
 */

/** The part of `process` the IPC store uses (tests pass a fake). */
export interface SecretChannel {
  send?: (message: unknown) => boolean
  on(event: 'message', listener: (message: any) => void): unknown
  on(event: 'disconnect', listener: () => void): unknown
}

/** Asks Faro's main process for each secret; nothing is cached here, so a change is seen at once. */
export class IpcSecretStore implements SecretStore {
  private seq = 0
  private waiting = new Map<number, { resolve: (v: string | undefined) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private closed = false
  private channel: SecretChannel
  private timeoutMs: number

  constructor(channel: SecretChannel = process as unknown as SecretChannel, timeoutMs = 60_000) {
    this.channel = channel
    this.timeoutMs = timeoutMs
    channel.on('message', (m: any) => {
      if (m?.type !== 'secret:result' || typeof m.id !== 'number') return
      const w = this.waiting.get(m.id)
      if (!w) return
      this.waiting.delete(m.id)
      clearTimeout(w.timer)
      if (m.ok === true) w.resolve(typeof m.value === 'string' ? m.value : undefined)
      else w.reject(new Error(typeof m.error === 'string' && m.error ? m.error : 'No pude usar los secretos de Faro'))
    })
    channel.on('disconnect', () => {
      this.closed = true
      for (const [id, w] of this.waiting) {
        clearTimeout(w.timer)
        w.reject(new Error('La app de Faro se cerró'))
        this.waiting.delete(id)
      }
    })
  }

  private call(op: 'get' | 'set' | 'delete', name: string, value?: string, extra: { superseded?: true } = {}): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      if (this.closed || typeof this.channel.send !== 'function') return reject(new Error('La app de Faro no está conectada'))
      const id = ++this.seq
      // Opening the store can wait on a one-time move of the old Keychain items: a generous limit.
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error('La app de Faro no respondió (secretos)'))
      }, this.timeoutMs)
      timer.unref?.()
      this.waiting.set(id, { resolve, reject, timer })
      try {
        this.channel.send({ type: 'secret', id, op, name, ...(value !== undefined ? { value } : {}), ...extra })
      } catch (e) {
        clearTimeout(timer)
        this.waiting.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  get(name: string) {
    return this.call('get', name)
  }
  async set(name: string, value: string) {
    await this.call('set', name, value)
  }
  async delete(name: string, o: { superseded?: boolean } = {}) {
    await this.call('delete', name, undefined, o.superseded ? { superseded: true } : {})
  }
}

class FileStore implements SecretStore {
  private path: string
  constructor(dataDir: string) {
    this.path = join(dataDir, 'secrets.dev.json')
  }
  private load(): Record<string, string> {
    if (!existsSync(this.path)) return {}
    return JSON.parse(readFileSync(this.path, 'utf8'))
  }
  private save(data: Record<string, string>) {
    writeFileSync(this.path, JSON.stringify(data, null, 2), { mode: 0o600 })
    chmodSync(this.path, 0o600)
  }
  async get(name: string) {
    return this.load()[name]
  }
  async set(name: string, value: string) {
    const data = this.load()
    data[name] = value
    this.save(data)
  }
  async delete(name: string) {
    const data = this.load()
    delete data[name]
    this.save(data)
  }
}

export function createSecretStore(dataDir: string): SecretStore {
  if (process.env.FARO_SECRETS === 'ipc' && typeof process.send === 'function') return new IpcSecretStore()
  if (process.env.FARO_SECRETS !== 'file') log.warn(`secretos de desarrollo en ${join(dataDir, 'secrets.dev.json')} (sin la app de Faro no hay llavero)`)
  return new FileStore(dataDir)
}
