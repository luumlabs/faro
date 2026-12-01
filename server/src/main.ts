// SPDX-License-Identifier: AGPL-3.0-only
// With the additional terms under section 7 of the license in NOTICE.md, at the root of the repository.
import { createServer } from 'node:http'
import { defaultDataDir } from './host-paths.ts'
import { HeadlessBase } from './headless/base.ts'
import { App } from './app.ts'
import { NewerDatabase } from './db.ts'
import { NEWER_DATA_EXIT } from '../../shared/newer-data.ts'
import { Auth } from './api/auth.ts'
import { bus } from './bus.ts'
import { createApi } from './api/http.ts'
import { attachSockets } from './api/ws.ts'
import { log, token } from './util.ts'

/*
 * The Faro server ("agentd"). Normally started by the desktop app, which passes:
 *   FARO_DATA_DIR      where the database, media and Actual cache live
 *   FARO_PORT          local port (bound to 127.0.0.1 only; the tailnet reaches it through faro-tsnet)
 *   FARO_TOKENS_VIA_IPC=1  then sends {type:'tokens', admin, strong, bridge, proxy} over IPC: the desktop's token,
 *                          the strong token Electron's main process sends only after Touch ID, the agents'
 *                          browser token and the proxy key shared with faro-tsnet (tailnet identity headers are
 *                          trusted only next to it). Standalone, FARO_ADMIN_TOKEN etc. or random ones are used,
 *                          and without FARO_PROXY_KEY no request counts as coming from the tailnet.
 * Run standalone for development with `npm run dev -w server`.
 */
const headless = process.env.FARO_SERVER_ONLY === '1'
if (headless) process.umask(0o077)
const dataDir = process.env.FARO_DATA_DIR ?? defaultDataDir()

/**
 * The desktop app hands the tokens over its IPC channel (FARO_TOKENS_VIA_IPC=1), so they never sit in this
 * process's environment or argv where `ps` and child processes could read them.
 */
async function receiveTokens(): Promise<{ admin: string; strong: string; bridge: string; proxy?: string }> {
  const env = { admin: process.env.FARO_ADMIN_TOKEN, strong: process.env.FARO_STRONG_TOKEN, bridge: process.env.FARO_BRIDGE_TOKEN, proxy: process.env.FARO_PROXY_KEY }
  for (const k of ['FARO_ADMIN_TOKEN', 'FARO_STRONG_TOKEN', 'FARO_BRIDGE_TOKEN', 'FARO_PROXY_KEY']) delete process.env[k]
  if (process.env.FARO_TOKENS_VIA_IPC === '1' && process.send) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('El escritorio no envió los tokens')), 15_000)
      const onMessage = (m: any) => {
        if (m?.type !== 'tokens' || typeof m.admin !== 'string' || typeof m.strong !== 'string' || typeof m.bridge !== 'string') return
        clearTimeout(timer)
        process.off('message', onMessage)
        resolve({ admin: m.admin, strong: m.strong, bridge: m.bridge, proxy: typeof m.proxy === 'string' ? m.proxy : undefined })
      }
      process.on('message', onMessage)
    })
  }
  return { admin: env.admin ?? token(), strong: env.strong ?? token(), bridge: env.bridge ?? token(), proxy: env.proxy }
}

const base = headless ? new HeadlessBase(dataDir) : undefined
const tokens = base ? { admin: token(), strong: token(), bridge: token(), proxy: token() } : await receiveTokens()
if (base) process.once('exit', () => base.close())
/** Flush before synchronous SQLite checks/copies, so the desktop sees the phase even while Node is busy. */
async function reportStarting(phase: 'database' | 'services') {
  if (!process.send) return
  await new Promise<void>((resolve) => process.send!({ type: 'starting', phase }, () => resolve()))
}
await reportStarting('database')
let app: App
try {
  app = new App(base ? { dataDir, realMac: false, secrets: base.secrets } : { dataDir })
} catch (e) {
  // Data a newer Faro wrote (an update was undone): not opened, not changed; the desktop says so and does not try again.
  if (e instanceof NewerDatabase) {
    log.error(e.message)
    process.exit(NEWER_DATA_EXIT)
  }
  throw e
}
await reportStarting('services')
// A standalone Mac base coexists with Faro.app. Keep its OAuth redirect usable across restarts.
const rememberPort = headless && process.platform === 'darwin' && process.env.FARO_PORT === undefined
const savedPort = rememberPort ? app.db.setting<number>('server.callbackPort', 0) : 0
const preferredPort = Number.isInteger(savedPort) && savedPort >= 1024 && savedPort <= 65535 ? savedPort : 0
const port = rememberPort ? preferredPort : Number(process.env.FARO_PORT ?? 47820)
let retryWithFreePort = preferredPort !== 0
const auth = new Auth(app.db, tokens)
let network: unknown = null
function setNetwork(status: unknown) {
  network = status
  bus.publish({ type: 'network.updated' })
}
const server = createServer()
server.headersTimeout = 30_000
server.requestTimeout = 300_000
server.keepAliveTimeout = 65_000
server.once('listening', async () => {
  retryWithFreePort = false
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing server port.')
    // OAuth redirects and the local tool sandbox both need the port the kernel actually bound.
    process.env.FARO_PORT = String(address.port)
    if (rememberPort && !preferredPort) app.db.setSetting('server.callbackPort', address.port)
    const handle = createApi(app, auth, { get: () => network, set: setNetwork })
    server.on('request', (req, res) => void handle(req, res))
    attachSockets(server, app, auth)
    await app.start()
    if (base) {
      await base.start(app, auth, address.port, tokens.proxy!, setNetwork, server)
    }
    log.info(`Faro escuchando en http://127.0.0.1:${address.port} · datos en ${dataDir}`)
    if (!process.send && !base) log.info(`token de desarrollo: ${tokens.admin}`)
    process.send?.({ type: 'ready', port: address.port })
  } catch (error) {
    log.error('Faro no pudo iniciar:', error)
    process.exit(1)
  }
})

server.on('error', async (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE' && retryWithFreePort) {
    // Keep the preferred port for the next start. Mobile clients can use the base during this collision.
    retryWithFreePort = false
    log.warn(`El puerto habitual ${preferredPort} está ocupado. Faro usará uno temporal en esta sesión.`)
    server.listen(0, '127.0.0.1')
    return
  }
  log.error(e.code === 'EADDRINUSE' ? `El puerto ${port} ya está en uso` : e)
  if (process.send && e.code === 'EADDRINUSE') await new Promise<void>((resolve) => process.send!({ type: 'startup:error', code: 'EADDRINUSE' }, () => resolve()))
  process.exit(1)
})

server.listen(port, '127.0.0.1')

let stopping = false
async function shutdown() {
  if (stopping) return process.exit(1)
  stopping = true
  // A stuck connector must not keep the data open after the desktop has gone.
  setTimeout(() => process.exit(1), 6_000).unref()
  log.info('apagando…')
  server.close()
  await Promise.all([base?.stop(), app.stop().catch(() => undefined)])
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('disconnect', shutdown)
process.on('unhandledRejection', (e) => log.error('unhandled', e))
// One failing tool or socket must not take every agent down with it.
process.on('uncaughtException', (e) => log.error('uncaught', e))
