import { liveViewToken } from '../../../shared/live-view.ts'
import { mobileOrigins } from './mobile-origins.ts'
import type { Server } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import type { App } from '../app.ts'
import { hostAllowed, type Auth, type Principal } from './auth.ts'
import { bus, type FaroEvent } from '../bus.ts'
import { Bucket, LIMITS, sanitizeViewport } from '../services/remote-input.ts'
import { nativeLive } from '../services/native-live.ts'
import { availabilityMode, displayAwakeEnabled, forgetAvailability, reportAvailability } from '../services/availability.ts'
import { LiveDrafts } from './live-drafts.ts'
import { noticeEvent } from '../services/push.ts'
import { log } from '../util.ts'

/*
 * Two WebSocket endpoints:
 *   /api/events  live updates for the apps (Mac and iPhone). The first message must be {type:'auth', token}.
 *                Then, from the app: {type:'watch', sessionKey, on, drive?} (the live view of an agent's browser;
 *                `drive`: she drives it from there), {type:'browser.input', sessionKey, events} (her taps and keys,
 *                only while she holds that window; services/remote-input.ts) and {type:'browser.viewport',
 *                sessionKey, width, height} (the phone's page size while it drives).
 *   /api/bridge  the desktop app's internal browser registers here (bridge token only). Only the desktop's own Node
 *                client (desktop/src/bridge-socket.ts) connects, and it sends no Origin: any upgrade that carries
 *                an Origin header is a web page and is refused before anything is read (it would otherwise be
 *                allowed to send a 16 MB first message before authenticating).
 * Browsers cannot set headers on WebSockets, so the token travels in the first message, not the URL.
 *
 * Close codes (ui/src/api/client.ts reads them; none of them alone makes a phone forget its pairing):
 *   4401  the token was checked and refused (unknown, revoked or expired); the reason says which. The phone then
 *         asks over HTTP, and only an explicit 'revoked' or 'expired' there makes it pair again.
 *   4408  no auth message in time (a slow link, an app suspended right after connecting): reconnect later.
 *   4400  the auth message was not JSON: reconnect later.
 */

/** How long a new socket has to send its auth message. Generous: a phone on a bad link must not be thrown out. */
export const AUTH_WINDOW_MS = 20_000
/** WebSocket pings; a peer that misses one is gone (a locked phone, a dropped link) and its socket is closed. */
export const PING_EVERY_MS = 25_000
/** Live browser frames are skipped for a peer that has this much unsent already. */
const FRAME_BACKLOG = 512 * 1024
/** A slow/stalled event consumer with more than 4 MB buffered is closed so memory never grows unbounded. */
const MAX_CLIENT_BACKLOG = 4 * 1024 * 1024
/** Hard cap on simultaneous /api/events WebSocket clients. */
const MAX_EVENTS_CLIENTS = 32
let clientSequence = 0

interface Client {
  who: Principal
  sequence: number
  /** Live views open on this app. */
  watching: Set<string>
  privateViews: Set<string>
  computer: Set<string>
  /** …of which it drives (she holds the window and uses it from there): faster frames. */
  driving: Set<string>
  /** Windows this app gave its page size to (the phone): theirs again when it leaves. */
  sized: Set<string>
  alive: boolean
  /** Her taps and keys, at a person's pace. */
  input: Bucket
  /** It already said how long coming back took (once per socket). */
  resumed?: boolean
}

/** Web pages have an http(s) Origin; Faro's apps have capacitor://, file://, "null" or none (Node clients). */
function originAllowed(origin: string | undefined): boolean {
  if (!origin || mobileOrigins.has(origin) || origin === 'null' || origin === 'file://') return true
  if (process.env.FARO_PACKAGED === '1' || process.env.NODE_ENV === 'production') return false
  return origin === 'http://localhost:5174' || origin === 'http://127.0.0.1:5174'
}

/** `authWindowMs`: tests shorten the auth window. */
/**
 * What an app back from a suspension reports («resumed»), as one line of the log: which device, how long it was
 * away and how long its socket took to be ready again. It comes from a device: only numbers, each within bounds,
 * and the device by its id (never a name she typed).
 */
export function resumedLine(who: Principal, m: { away?: unknown; ms?: unknown; tries?: unknown } | null | undefined): string {
  const n = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : 0)
  return `resumed ${who.kind === 'device' ? who.deviceId : 'desktop'}: away ${Math.round(n(m?.away, 30 * 86_400_000) / 1000)} s, ready in ${n(m?.ms, 600_000)} ms, ${n(m?.tries, 99)} tries`
}

export function attachSockets(server: Server, app: App, auth: Auth, opts: { authWindowMs?: number } = {}) {
  // The browser bridge carries screenshots and pages: large messages, from the Mac's own process (admin token).
  const bridgeWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 })
  // The apps' socket: nothing it receives is larger than LIMITS.bytes characters (a character is up to 4 bytes). The first
  // message is read whole before the token is checked, and any page can open this socket (Origin «null»), so
  // it is never given more room than that.
  const eventsWss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.bytes * 4 })
  const clients = new Map<WebSocket, Client>()

  // The replies in flight, so an app that connects mid-reply gets them whole in `ready` (live-drafts.ts).
  const drafts = new LiveDrafts()
  const unsubscribe = bus.subscribe((event: FaroEvent) => {
    drafts.note(event)
    if (event.type === 'devices.updated' && [...clients.values()].some((c) => c.who.kind === 'device')) {
      // A revoked phone (from the Mac, or by itself) stops hearing approvals and messages now, not whenever its
      // socket happens to reconnect: the token was only checked when the socket opened.
      const live = new Set(auth.devices().filter((d) => !d.revoked).map((d) => d.id))
      for (const [socket, c] of clients) {
        if (c.who.kind !== 'device' || live.has(c.who.deviceId)) continue
        clients.delete(socket)
        forget(c)
        socket.close(4401, 'revoked')
      }
    }
    // Frames and focus of a live view go only to the apps watching that window (the person's own), never further.
    const frame = event.type === 'browser.frame' || event.type === 'browser.focus'
    const stream = event.type === 'browser.stream'
    const inputRejected = event.type === 'browser.input-rejected'
    const computer = event.type === 'computer.frame'
    const payload = JSON.stringify(noticeEvent(app, event))
    // The address to sign in a connector (its OAuth link with the one-time `state`, Proton's login link) is for the
    // Mac: the HTTP API withholds it from phones, and so does this socket.
    const signIn = event.type === ('mcp.auth' as FaroEvent['type']) || (event.type === ('proton.setup' as FaroEvent['type']) && 'url' in event)
    const forDevices = signIn ? JSON.stringify({ ...event, url: undefined }) : payload
    for (const [socket, c] of clients) {
      if (socket.readyState !== 1) continue
      if (socket.bufferedAmount > MAX_CLIENT_BACKLOG) {
        clients.delete(socket)
        socket.terminate()
        forget(c)
        continue
      }
      if ((stream || inputRejected) && !c.watching.has(String(event.sessionKey))) continue
      if (inputRejected && event.private === true && !c.privateViews.has(String(event.sessionKey))) continue
      if (frame && (!c.watching.has(String(event.sessionKey)) || socket.bufferedAmount > FRAME_BACKLOG)) continue
      if (frame && event.private === true && !c.privateViews.has(String(event.sessionKey))) continue
      if (computer && (!c.computer.has(String(event.sessionKey)) || socket.bufferedAmount > FRAME_BACKLOG)) continue
      if (computer) {
        const status = nativeLive(app).status(String(event.sessionKey), c.who)
        socket.send(JSON.stringify({ ...event, canInput: status.canInput, canReturn: status.canReturn }))
      } else socket.send(c.who.kind === 'device' ? forDevices : payload)
    }
  })

  const watchers = (sessionKey: string) => [...clients.values()].filter((c) => c.watching.has(sessionKey)).length
  const drivers = (sessionKey: string) => [...clients.values()].filter((c) => c.driving.has(sessionKey)).length
  const rewatch = (key: string) => app.bridge.watch(key, watchers(key) > 0, drivers(key) > 0)
  const rewatchComputer = (key: string) => nativeLive(app).watch(key, [...clients.values()].some((c) => c.computer.has(key)))
  /** A client is gone (closed, or stopped answering): its live views stop, and a phone-sized window gets its size back. */
  const forget = (c: Client) => {
    forgetAvailability(app, c)
    for (const key of c.watching) rewatch(key)
    for (const key of c.sized) if (!drivers(key)) app.bridge.viewport?.(key, null)
    for (const key of c.computer) rewatchComputer(key)
  }

  server.on('upgrade', (req, socket, head) => {
    // A request target that is not a URL («//») has no path: the socket goes, like any other path we do not serve
    // (thrown from this listener it would reach uncaughtException and leave the socket open).
    let path: string | undefined
    try {
      path = new URL(req.url ?? '/', 'http://faro.local').pathname
    } catch {}
    if (path !== '/api/events' && path !== '/api/bridge') return socket.destroy()
    // The bridge's only client is the desktop's Node socket, which has no Origin. A page (Origin «null» included) never gets
    // a socket here, so none can make the server buffer its 16 MB first message.
    if (path === '/api/bridge' && req.headers.origin !== undefined) return socket.destroy()
    // The same rules as HTTP: no rebound names, no web pages.
    if (!hostAllowed(req.headers.host) || !(originAllowed(req.headers.origin) || auth.isWindowOrigin(req))) return socket.destroy()
    // Tailnet headers without faro-tsnet's key are a local process posing as a peer; the agents' browser bridge
    // lives on this Mac and is never reachable from the tailnet.
    const via = auth.via(req)
    if (via.kind === 'forged' || (via.kind === 'tailnet' && path === '/api/bridge')) return socket.destroy()
    if (path === '/api/events' && clients.size >= MAX_EVENTS_CLIENTS) return socket.destroy()
    const wss = path === '/api/bridge' ? bridgeWss : eventsWss
    wss.handleUpgrade(req, socket, head, (ws) => {
      const timer = setTimeout(() => ws.close(4408, 'auth timeout'), opts.authWindowMs ?? AUTH_WINDOW_MS)
      ws.on('error', () => undefined)
      ws.once('close', () => clearTimeout(timer))
      ws.once('message', (raw) => {
        clearTimeout(timer)
        let msg: any
        try {
          msg = JSON.parse(String(raw))
        } catch {
          return ws.close(4400, 'bad auth')
        }
        if (path === '/api/bridge') {
          if (msg?.type !== 'auth' || !auth.isBridge(msg.token)) return ws.close(4401, 'unauthorized')
          ws.send(JSON.stringify({ type: 'ready' }))
          app.bridge.attach(ws)
          return
        }
        if (msg?.type !== 'auth') return ws.close(4400, 'bad auth')
        const { who, why } = auth.checkRequest(req, msg.token)
        if (!who) return ws.close(4401, why ?? 'unknown')
        const client: Client = { who, sequence: ++clientSequence, watching: new Set<string>(), privateViews: new Set<string>(), computer: new Set<string>(), driving: new Set<string>(), sized: new Set<string>(), alive: true, input: new Bucket() }
        clients.set(ws, client)
        ws.on('pong', () => (client.alive = true))
        ws.send(JSON.stringify({ type: 'ready', running: app.runtime.running(), runningAgents: app.runtime.runningAgents?.() ?? {}, runStarts: app.runtime.runStarts?.() ?? {}, taskProgress: app.runtime.runningProgress?.() ?? drafts.progressSnapshot(), drafts: drafts.snapshot(), browser: app.bridge.connected, keepAwake: availabilityMode(app), keepDisplayAwake: displayAwakeEnabled(app) }))
        ws.on('message', (data) => {
          client.alive = true
          try {
            const raw = String(data)
            if (raw.length > LIMITS.bytes) return
            const m = JSON.parse(raw)
            const key = typeof m?.sessionKey === 'string' && m.sessionKey.length < 200 ? (m.sessionKey as string) : undefined
            if (m?.type === 'power.report') {
              if (client.who.kind === 'desktop') reportAvailability(app, client, client.sequence, m)
            } else if (m?.type === 'computer.watch' && key) {
              app.conversations.get(key)
              if (m.on && (client.computer.size < 4 || client.computer.has(key))) client.computer.add(key)
              else client.computer.delete(key)
              rewatchComputer(key)
            } else if (m?.type === 'watch' && key) {
              if (m.on && m.private === true) client.privateViews.add(key)
              else client.privateViews.delete(key)
              if (m.on) client.watching.add(key)
              else client.watching.delete(key)
              if (m.on && m.drive === true) client.driving.add(key)
              else client.driving.delete(key)
              rewatch(key)
              if (!client.driving.has(key) && client.sized.delete(key) && !drivers(key)) app.bridge.viewport?.(key, null)
            } else if (m?.type === 'browser.input' && key) {
              // Her own taps and keys: only while she holds that window, at a person's pace. Never logged.
              const n = Array.isArray(m.events) ? Math.min(m.events.length, LIMITS.events) : 0
              if (n && (m.private !== true || client.privateViews.has(key)) && app.bridge.isHeld?.(key) && client.input.take(n)) { app.bridge.input(key, m.events, m); app.challenge.touch(key) }
            } else if (m?.type === 'browser.viewport' && key) {
              const size = sanitizeViewport(m.width, m.height)
              if (size && liveViewToken(m.viewportId) && client.driving.has(key) && app.bridge.isHeld?.(key)) {
                client.sized.add(key)
                app.bridge.viewport(key, size, m)
              } else if (!size && client.sized.delete(key) && !drivers(key)) app.bridge.viewport(key, null, m)
            } else if (m?.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }))
            // An app back from a suspension says how long coming back took: the log is where a slow return shows.
            // (Once per socket: a return is one line.)
            else if (m?.type === 'resumed' && !client.resumed) {
              client.resumed = true
              log.info(resumedLine(client.who, m))
            }
          } catch {}
        })
        ws.on('close', () => {
          if (!clients.delete(ws)) return
          forget(client)
        })
      })
    })
  })

  // Keep NATs and the tailnet proxy from dropping idle sockets, and drop peers that stopped answering: a half-open
  // socket (a locked phone, lost coverage) would otherwise pile up frames and keep a watched browser window alive.
  const sweep = () => {
    for (const [socket, c] of clients) {
      if (socket.readyState !== 1) continue
      if (socket.bufferedAmount > MAX_CLIENT_BACKLOG) {
        clients.delete(socket)
        socket.terminate()
        forget(c)
        continue
      }
      if (!c.alive) {
        clients.delete(socket)
        socket.terminate()
        forget(c)
        continue
      }
      c.alive = false
      socket.ping()
    }
  }
  const pinger = setInterval(sweep, PING_EVERY_MS)
  pinger.unref()
  return {
    sweep,
    /** Stops listening to the bus and pinging (tests open several servers in one process). */
    close() {
      nativeLive(app).close()
      unsubscribe()
      clearInterval(pinger)
      for (const [socket, client] of clients) { forgetAvailability(app, client); socket.terminate() }
      clients.clear()
    },
  }
}
