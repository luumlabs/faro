import { say } from '../i18n/index.ts'
import { randomUUID } from 'node:crypto'
import { constants, accessSync, closeSync, lstatSync, openSync, statSync, unlinkSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect, Socket } from 'node:net'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { App } from '../app.ts'
import type { Auth } from '../api/auth.ts'
import { noteTailnet } from '../services/health.ts'
import { Tailnet, type TailnetStatus } from '../../../shared/tailnet.ts'
import { encodePairingCode, pairingHost, tailnetPayload } from '../../../shared/pairing-code.ts'
import { privateDirectory, ServerCredentials } from './credentials.ts'
import { GuestDesktop, guestSocket, readGuestBody } from './desktop.ts'
import { UserError } from '../util.ts'
import { validUnixSocket } from '../host-paths.ts'

export function ownerSocket(dataDir: string, env = process.env): string {
  const path = env.FARO_SERVER_SOCKET ?? join(dataDir, 'owner.sock')
  if (!validUnixSocket(path)) throw new Error('Set FARO_SERVER_SOCKET to a short absolute path in a private directory.')
  return path
}

async function removeStaleSocket(path: string) {
  const old = lstatSync(path, { throwIfNoEntry: false })
  if (!old) return
  if (!old.isSocket() || old.uid !== process.getuid?.()) throw new Error(`Refusing to replace ${basename(path)}.`)
  await new Promise<void>((resolve, reject) => {
    const probe = connect(path)
    probe.setTimeout(2000, () => probe.destroy(new Error('The Faro owner socket is busy.')))
    probe.once('connect', () => { probe.destroy(); reject(new Error('Another service owns the Faro owner socket.')) })
    probe.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return resolve()
      if (err.code !== 'ECONNREFUSED') return reject(err)
      try {
        const current = lstatSync(path, { throwIfNoEntry: false })
        if (current && current.dev === old.dev && current.ino === old.ino) unlinkSync(path)
        resolve()
      } catch (error) { reject(error) }
    })
  })
}

export function attachLocalChat(owner: Server, api: Server, auth: Auth, baseId: string) {
  // One forwarded TCP connection becomes one ordinary API connection. The
  // renderer key is scoped to this socket; the admin and strong keys stay here.
  owner.on('connect', (req, socket, head) => {
    const key = req.headers['x-faro-window']
    if (req.url !== '/local-chat' || req.headers['x-faro-base'] !== baseId || head.length || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !(socket instanceof Socket)) {
      socket.destroy()
      return
    }
    auth.bindLocalWindow(socket, key)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    api.emit('connection', socket)
    socket.resume()
  })
}

/** A kernel-held SQLite lock also protects a data volume shared by two containers. */
export class HeadlessBase {
  readonly secrets: ServerCredentials
  private lock: DatabaseSync
  private socket: string
  private owner?: Server
  private tunnel?: Tailnet
  private data: string

  constructor(dataDir: string) {
    this.data = privateDirectory(dataDir)
    this.socket = ownerSocket(this.data)
    privateDirectory(dirname(this.socket))
    const lockPath = join(this.data, 'server-instance.sqlite')
    const stat = lstatSync(lockPath, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid server lock file.')
    closeSync(openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600))
    this.lock = new DatabaseSync(lockPath)
    try {
      this.lock.exec('BEGIN EXCLUSIVE')
      this.secrets = new ServerCredentials(this.data)
    } catch (err) {
      this.lock.close()
      if ((err as { errcode?: number }).errcode === 5) throw new Error('A Faro Server already owns this data directory.')
      throw err
    }
  }

  async start(app: App, auth: Auth, port: number, proxyKey: string, setNetwork: (status: TailnetStatus) => void, api: Server) {
    const binary = process.env.FARO_TSNET_BIN ?? join(dirname(process.argv[1]!), 'faro-tsnet')
    if (!isAbsolute(binary) || !statSync(binary, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Set FARO_TSNET_BIN to the absolute path of the faro-tsnet executable.')
    }
    accessSync(binary, constants.X_OK)
    privateDirectory(join(this.data, 'tailscale'))
    const hostname = process.env.FARO_TAILNET_HOSTNAME ?? 'faro-linux'
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) throw new Error('Invalid FARO_TAILNET_HOSTNAME.')
    const tunnel = new Tailnet(port, proxyKey, {
      binary: () => binary, data: () => this.data, hostname: () => hostname, allowed: () => true,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: process.env.LANG, SSL_CERT_FILE: process.env.SSL_CERT_FILE },
    })
    this.tunnel = tunnel
    tunnel.onChange(status => { setNetwork(status); noteTailnet(app.db, status) })
    let baseId = app.db.setting<string | null>('server.baseId', null)
    if (!baseId) { baseId = randomUUID(); app.db.setSetting('server.baseId', baseId) }
    const desktopPath = guestSocket()
    const desktop = new GuestDesktop(desktopPath)
    const waylandShare = desktopPath && desktopPath === process.env.FARO_WAYLAND_SOCKET ? desktopPath : undefined
    const owner = createServer(async (req, res) => {
      const reply = (code: number, body: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      try {
        if (req.method === 'GET' && req.url === '/status') return reply(200, { baseId, port, network: tunnel.status, waylandShare })
        if (req.method === 'GET' && req.url === '/devices') return reply(200, auth.devices())
        if (req.method === 'GET' && req.url === '/desktop/status') return reply(200, await desktop.status())
        if (req.method === 'GET' && req.url === '/desktop/observe') return reply(200, await desktop.observe('owner'))
        if (req.method === 'POST' && req.url === '/desktop/act') return reply(200, await desktop.act('owner', await readGuestBody(req)))
        if (req.method === 'POST' && req.url === '/desktop/handoff') {
          const body = await readGuestBody(req)
          let holder = 'owner'
          if (body.conversation !== null) {
            if (typeof body.conversation !== 'string') throw new UserError(say('http.guestExpectedChat'))
            holder = 'chat:' + app.conversations.get(body.conversation).id
          }
          return reply(200, await desktop.handoff(holder, await desktop.status()))
        }
        if (req.method === 'POST' && req.url === '/pair') {
          const host = pairingHost(tunnel.status)
          if (!host) return reply(409, { error: 'Connect the base to your private network first. Run faro-server status for the sign-in link.' })
          const pair = auth.startPairing('tailscale')
          const payload = tailnetPayload(host, pair.secret)
          return reply(200, { code: encodePairingCode(payload), expiresAt: pair.expiresAt })
        }
        const id = req.url?.match(/^\/devices\/([A-Za-z0-9_-]{1,120})$/)?.[1]
        if (req.method === 'DELETE' && id) {
          if (!auth.devices().some(device => device.id === id)) return reply(404, { error: 'Unknown device.' })
          auth.revoke(id)
          app.backups.refreshSoon()
          return reply(200, { revoked: id })
        }
        return reply(404, { error: 'Unknown owner command.' })
      } catch (err) {
        if (err instanceof UserError) return reply(err.status, { error: err.message })
        return reply(500, { error: 'Faro could not complete the owner command.' })
      }
    })
    this.owner = owner
    attachLocalChat(owner, api, auth, baseId)
    owner.requestTimeout = 10_000
    await removeStaleSocket(this.socket)
    await new Promise<void>((resolve, reject) => {
      owner.once('error', reject)
      owner.listen(this.socket, () => { owner.off('error', reject); resolve() })
    })
    tunnel.start()
  }

  stop() {
    this.owner?.close()
    return this.tunnel?.stop()
  }

  close() {
    this.secrets.close()
    this.lock.close()
  }
}
