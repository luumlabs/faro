import type { Socket } from 'node:net'
import WebSocket from 'ws'

/*
 * How the desktop opens its sockets to Faro's own server (/api/bridge for the agents' browser, /api/events for
 * keep-awake and notifications). It is the Node `ws` client, never a page: it sends no Origin header, and the server
 * relies on that: /api/bridge refuses every upgrade that carries one (server/src/api/ws.ts), because only a web page
 * has an Origin and a web page must never reach the bridge. Do not pass `origin` or an `Origin` header here.
 */

/** A WebSocket to the local server over a connection that already proved it is Faro's server (server-proof.ts). */
export function dialLocal(port: number, path: string, connection: Socket): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}${path}`, { createConnection: () => connection })
}

/** A WebSocket to a Faro server address (AgentBrowser's default, when no proven connection is supplied). */
export function dialUrl(url: string): WebSocket {
  return new WebSocket(url)
}
