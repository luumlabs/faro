import { say, type Key } from '../i18n/index.ts'
import { connect } from 'node:net'
import { validUnixSocket } from '../host-paths.ts'
import type { IncomingMessage } from 'node:http'
import { UserError } from '../util.ts'

export interface DesktopState { platform?: 'macos' | 'wayland'; canPaste?: boolean; session: string; revision: number; holder: string; width: number; height: number }
type UnchangedFrame = DesktopState & { frame: string; title: string; unchanged: true }
export interface DesktopFrame extends DesktopState { frame: string; title: string; mime: 'image/jpeg'; image: string }
const token = /^[a-f0-9]{32}$/
const requestId = /^[A-Za-z0-9_-]{1,100}$/
export const guestLimit = 3 * 1024 * 1024
const socketErrors: Record<string, Key> = {
  guest_unavailable: 'http.guestUnavailable',
  clipboard_unavailable: 'http.guestClipboard',
  guest_permissions: 'http.guestPermissions',
  control_held: 'http.guestHeld',
  observe_again: 'http.guestChanged',
  session_changed: 'http.guestRestarted',
  request_conflict: 'http.guestIdUsed',
  invalid_request: 'http.guestInvalidAction',
  outcome_unknown: 'http.guestUnknownOutcome',
}

export function guestSocket(): string | undefined {
  if (!['linux', 'darwin'].includes(process.platform) || process.env.FARO_SERVER_ONLY !== '1') return
  const path = process.env.FARO_DESKTOP_SOCKET ?? (process.platform === 'linux' ? process.env.FARO_WAYLAND_SOCKET : undefined)
  if (path && validUnixSocket(path)) return path
}

export async function readGuestBody(message: IncomingMessage | NodeJS.ReadableStream): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of message) {
    const data = Buffer.from(chunk)
    size += data.length
    if (size > 32_000) throw new UserError(say('http.guestTooLarge'), 413)
    chunks.push(data)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch {}
  throw new UserError(say('http.guestExpectedJson'), 400)
}

export class GuestDesktop {
  constructor(privatePath = guestSocket()) { this.path = privatePath }
  private path?: string

  private async request(op: string, args: Record<string, unknown> = {}): Promise<any> {
    if (!this.path) throw new UserError(say('http.guestNotConfigured'), 503)
    const deadline = op === 'act' || op === 'handoff' ? Date.now() + 7500 : undefined
    const line = JSON.stringify({ ...args, op, deadline }) + '\n'
    if (Buffer.byteLength(line) > 32768) throw new UserError(say('http.guestTooLarge'), 413)
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const socket = connect(this.path!)
      const chunks: Buffer[] = []
      let size = 0
      const timer = setTimeout(() => socket.destroy(new Error('timeout')), 8000)
      socket.on('connect', () => socket.end(line))
      socket.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > guestLimit) socket.destroy(new Error('size'))
        else chunks.push(chunk)
      })
      socket.once('end', () => resolve(Buffer.concat(chunks)))
      socket.once('error', reject)
      socket.once('close', () => clearTimeout(timer))
    }).catch((error: NodeJS.ErrnoException) => {
      if (this.path === process.env.FARO_WAYLAND_SOCKET && ['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '')) {
        throw new UserError(say('http.shareWayland'), 412)
      }
      throw new UserError(op === 'act' ? say(socketErrors.outcome_unknown!) : say('http.guestUnavailable'), 503)
    })
    let response
    try { response = JSON.parse(raw.toString('utf8')) } catch {}
    if (response?.ok === true && response.result && typeof response.result === 'object') return response.result
    const code = response?.error
    if (typeof code === 'string' && Object.hasOwn(socketErrors, code)) throw new UserError(say(socketErrors[code]!), code === 'invalid_request' ? 400 : code === 'guest_permissions' ? 428 : code === 'guest_unavailable' ? 503 : 409)
    throw new UserError(op === 'act' ? say(socketErrors.outcome_unknown!) : say('http.guestInvalidResponse'), 502)
  }

  private state(value: any): DesktopState {
    if (typeof value?.session !== 'string' || !token.test(value.session) || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
        typeof value.holder !== 'string' || !/^(owner|chat:[a-zA-Z0-9_-]{1,100}|person:[a-f0-9]{64})$/.test(value.holder) ||
        ![value.width, value.height].every(n => Number.isInteger(n) && n > 0 && n <= 4096)) throw new UserError(say('http.guestInvalidState'), 502)
    const { session, revision, holder, width, height } = value
    return { session, revision, holder, width, height, ...(value.platform === 'macos' || value.platform === 'wayland' ? { platform: value.platform } : {}),
      ...(value.platform === 'wayland' ? { canPaste: value.canPaste === true } : {}) }
  }

  async status() { return this.state(await this.request('status')) }

  async observe(actor: string, watchHolder?: string): Promise<DesktopFrame>
  async observe(actor: string, watchHolder: string | undefined, after: string | undefined): Promise<DesktopFrame | UnchangedFrame>
  async observe(actor: string, watchHolder?: string, after?: string): Promise<DesktopFrame | UnchangedFrame> {
    if (after !== undefined && !token.test(after)) throw new UserError(say('http.guestInvalidPrevious'), 400)
    const value = await this.request(watchHolder ? 'watch' : 'observe', { actor, holder: watchHolder, after })
    const state = this.state(value)
    const title = typeof value.title === 'string' ? value.title.slice(0, 200) : ''
    if (after && value.unchanged === true && value.frame === after) return { ...state, title, frame: after, unchanged: true }
    if (typeof value.frame !== 'string' || !token.test(value.frame) || value.mime !== 'image/jpeg' ||
        typeof value.image !== 'string' || !value.image.startsWith('/9j/') || value.image.length > guestLimit) throw new UserError(say('http.guestInvalidFrame'), 502)
    return { ...state, frame: value.frame, title, mime: 'image/jpeg', image: value.image }
  }

  async handoff(holder: string, expected: Pick<DesktopState, 'session' | 'revision'>) {
    return this.state(await this.request('handoff', { actor: 'owner', holder, session: expected.session, revision: expected.revision }))
  }

  async act(actor: string, input: Record<string, unknown>) {
    const { session, frame, id, action } = input
    if (typeof session !== 'string' || !token.test(session) || typeof frame !== 'string' || !token.test(frame) ||
        typeof id !== 'string' || !requestId.test(id) || !action || typeof action !== 'object' || Array.isArray(action)) throw new UserError(say('http.guestExpectedAction'), 400)
    const result = await this.request('act', { actor, session, frame, id, action })
    if (result.outcome !== 'dispatched' || typeof result.duplicate !== 'boolean') throw new UserError(say(socketErrors.outcome_unknown!), 502)
    return { outcome: 'dispatched' as const, duplicate: result.duplicate as boolean }
  }
}
