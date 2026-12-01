import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { protectedEndpoint, protectedId, type ProtectedEndpoint, type ProtectedScope } from '../../shared/protected-access.ts'
import { verifyProtectedPeer } from './protected-peer.mts'
import { t as tx } from './i18n/index.ts'

type Pending = { resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout }

/** A bounded protocol with the signed native engine, never a general socket proxy. */
class Channel {
  readonly socket: Socket
  readonly endpoint: ProtectedEndpoint
  private buffered = Buffer.alloc(0)
  private pending = new Map<string, Pending>()
  private dead = false
  constructor(socket: Socket, endpoint: ProtectedEndpoint) {
    this.socket = socket; this.endpoint = endpoint
    socket.on('data', chunk => this.read(chunk as Buffer))
    socket.on('close', () => this.close())
    socket.on('error', () => this.close())
  }
  request(operation: 'grant' | 'revoke', scope: ProtectedScope): Promise<void> {
    if (this.dead) return Promise.reject(new Error(tx('protectedAccess.disconnected')))
    const id = randomUUID()
    const data = Buffer.from(JSON.stringify({ version: 1, id, operation, challenge: this.endpoint.challenge,
      runId: scope.runId, conversationId: scope.conversationId }))
    const size = Buffer.alloc(4); size.writeUInt32BE(data.length)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error(tx('protectedAccess.timedOut'))), 2500)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.write(Buffer.concat([size, data]), error => { if (error) this.close(error) })
    })
  }
  private read(chunk: Buffer) {
    if (this.dead) return
    if (this.buffered.length + chunk.length > 32_768) return this.close(new Error(tx('protectedAccess.oversized')))
    this.buffered = Buffer.concat([this.buffered, chunk])
    while (this.buffered.length >= 4) {
      const size = this.buffered.readUInt32BE(0)
      if (!size || size > 16_384) return this.close(new Error(tx('protectedAccess.frame')))
      if (this.buffered.length < size + 4) return
      let reply: any
      try { reply = JSON.parse(this.buffered.subarray(4, size + 4).toString('utf8')) }
      catch { return this.close(new Error(tx('protectedAccess.malformed'))) }
      this.buffered = this.buffered.subarray(size + 4)
      const pending = this.pending.get(reply?.id)
      if (reply?.version !== 1 || typeof reply.ok !== 'boolean' || !pending) return this.close(new Error(tx('protectedAccess.unexpected')))
      clearTimeout(pending.timer); this.pending.delete(reply.id)
      if (reply.ok) pending.resolve()
      else pending.reject(new Error(typeof reply.error === 'string' ? reply.error.slice(0, 240) : tx('protectedAccess.denied')))
    }
  }
  close(error = new Error(tx('protectedAccess.closed'))) {
    if (this.dead) return
    this.dead = true; this.socket.destroy()
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
  }
}

/** Owned by the authenticated desktop bridge. Closing it revokes every native lease. */
export class ProtectedAccessClient {
  private verify: (socket: Socket, pid: number) => boolean
  private channels = new Map<string, Promise<Channel>>()
  private finished = new Map<string, number>()
  private epoch = 0
  constructor(verify: (socket: Socket, pid: number) => boolean = verifyProtectedPeer) { this.verify = verify }

  private scope(value: unknown): ProtectedScope {
    const scope = value as Partial<ProtectedScope> | null
    if (!scope || !protectedEndpoint(scope.endpoint, process.getuid?.() ?? -1)
      || !protectedId(scope.runId) || !protectedId(scope.conversationId)) throw new Error(tx('protectedAccess.invalidScope'))
    return scope as ProtectedScope
  }
  async grant(value: unknown): Promise<{ ok: true }> {
    const scope = this.scope(value), epoch = this.epoch
    const key = `${scope.conversationId}/${scope.runId}`
    if (this.finished.has(key)) throw new Error(tx('protectedAccess.ended'))
    const channel = await this.channel(scope.endpoint)
    if (epoch !== this.epoch || this.finished.has(key)) throw new Error(tx('protectedAccess.ended'))
    await channel.request('grant', scope)
    if (epoch !== this.epoch || this.finished.has(key)) {
      await channel.request('revoke', scope).catch(() => undefined)
      throw new Error(tx('protectedAccess.ended'))
    }
    return { ok: true }
  }
  async revoke(value: unknown): Promise<{ ok: true }> {
    const scope = this.scope(value)
    this.finished.set(`${scope.conversationId}/${scope.runId}`, Date.now())
    for (const [key, time] of this.finished) if (time < Date.now() - 300_000) this.finished.delete(key)
    const existing = this.channels.get(scope.endpoint.path)
    if (existing) await (await existing).request('revoke', scope)
    return { ok: true }
  }
  private channel(endpoint: ProtectedEndpoint): Promise<Channel> {
    const existing = this.channels.get(endpoint.path)
    if (existing) return existing.then(channel => {
      if (channel.endpoint.pid !== endpoint.pid || channel.endpoint.challenge !== endpoint.challenge) throw new Error(tx('protectedAccess.processChanged'))
      return channel
    })
    if (this.channels.size >= 8) throw new Error(tx('protectedAccess.tooMany'))
    const epoch = this.epoch
    const connection = (async () => {
      const [directory, file] = await Promise.all([lstat(dirname(endpoint.path)), lstat(endpoint.path)])
      const uid = process.getuid?.()
      if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0
        || !file.isSocket() || file.uid !== uid || (file.mode & 0o077) !== 0) throw new Error(tx('protectedAccess.untrustedSocket'))
      const socket = createConnection(endpoint.path)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { socket.destroy(); reject(new Error(tx('protectedAccess.timedOut'))) }, 2500)
        socket.once('connect', () => { clearTimeout(timer); resolve() })
        socket.once('error', error => { clearTimeout(timer); reject(error) })
      })
      if (epoch !== this.epoch || !this.verify(socket, endpoint.pid)) { socket.destroy(); throw new Error(tx('protectedAccess.signature')) }
      const channel = new Channel(socket, endpoint)
      socket.once('close', () => { if (this.channels.get(endpoint.path) === connection) this.channels.delete(endpoint.path) })
      return channel
    })()
    this.channels.set(endpoint.path, connection)
    connection.catch(() => { if (this.channels.get(endpoint.path) === connection) this.channels.delete(endpoint.path) })
    return connection
  }
  close() {
    this.epoch++
    for (const channel of this.channels.values()) void channel.then(c => c.close()).catch(() => undefined)
    this.channels.clear()
  }
}
