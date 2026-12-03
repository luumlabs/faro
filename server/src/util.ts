import { randomBytes, createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { language } from './i18n/index.ts'

/**
 * How Faro opens a file it reads to hand on or to serve, at a path with no links in it (resolved, or found at start):
 * read only, never through a link — on the Mac none anywhere on the way (O_NOFOLLOW_ANY, macOS 11), so a folder swapped
 * for one after the path was checked opens nothing; elsewhere, not the file itself — and never waiting on a pipe put
 * there (O_NONBLOCK: the open of one would hold the whole server).
 */
export const OPEN_NO_LINKS = constants.O_RDONLY | constants.O_NONBLOCK | (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW)

const ALPHABET = '0123456789abcdefghijkmnopqrstuvwxyz'

/** Short, sortable-enough ids: a type prefix plus 14 random base-35 characters. */
export function id(prefix: string): string {
  const bytes = randomBytes(14)
  let out = ''
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length]
  return `${prefix}_${out}`
}

export function now(): string {
  return new Date().toISOString()
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** The same JSON value has the same encoding even when its object keys arrive in a different order. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const fields = value as Record<string, unknown>
    return `{${Object.keys(fields).sort().map(key => `${JSON.stringify(key)}:${stableJson(fields[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function token(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

/**
 * The JSON object a model's reply carries, even when it fenced it or said a sentence before it (a provider without a
 * JSON mode does this now and then): the outermost {…}. Throws when there is none or it does not parse.
 */
export function jsonObjectIn(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) throw new SyntaxError('no JSON object in the reply')
  return JSON.parse(text.slice(start, end + 1))
}

/** Replace Markdown links with their labels in one pass, including malformed runs of opening brackets. */
export function linkLabels(text: string): string {
  const out: string[] = []
  let kept = 0, open = -1, close = -1, url = -1
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (url >= 0) {
      if (c === ')') {
        if (i > url) {
          out.push(text.slice(kept, open), text.slice(open + 1, close))
          kept = i + 1
        }
        open = close = url = -1
      }
    } else if (c === '[' && open < 0) open = i
    else if (c === ']' && open >= 0) {
      if (i > open + 1 && text[i + 1] === '(') { close = i; url = i + 2; i++ }
      else open = -1
    }
  }
  out.push(text.slice(kept))
  return out.join('')
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}… [${text.length - max} caracteres más]`
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function timeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

export function localNow(): string {
  const d = new Date()
  // Her locale (the model reads «Monday…» in English and may repeat it).
  const locale = language().locale
  const date = d.toLocaleDateString(locale, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  return `${date}, ${time} (${timeZone()})`
}

/**
 * The server log (logs/server.log, rotated by the desktop and emptied by «Borrar todo») is for diagnosing Faro, not
 * a record of her life: log ids, counts, lengths and reasons, never what she said or what Faro knows about her.
 * As a net, any long text is cut, so a message or a page pasted into an error does not land there whole.
 */
const LOG_TEXT_MAX = 400
function capped(a: unknown): unknown {
  if (typeof a === 'string') return a.length > LOG_TEXT_MAX ? `${a.slice(0, LOG_TEXT_MAX)}… [${a.length - LOG_TEXT_MAX} caracteres más]` : a
  if (a instanceof Error && a.message.length > LOG_TEXT_MAX) {
    const e = new Error(`${a.message.slice(0, LOG_TEXT_MAX)}… [${a.message.length - LOG_TEXT_MAX} caracteres más]`)
    e.stack = `${e.message}\n${String(a.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).join('\n')}`
    return e
  }
  return a
}

export const log = {
  info: (...args: unknown[]) => console.log('[faro]', ...args.map(capped)),
  warn: (...args: unknown[]) => console.warn('[faro]', ...args.map(capped)),
  error: (...args: unknown[]) => console.error('[faro]', ...args.map(capped)),
}

/** Environment for child processes: never pass Faro's own secrets (tokens) down. */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!/^FARO_(ADMIN|STRONG|BRIDGE)_TOKEN$/.test(k) && !/(API_KEY|SECRET|TOKEN|PASSWORD)$/i.test(k)) env[k] = v
  return { ...env, ...extra }
}

export class UserError extends Error {
  status: number
  readonly code?: string
  constructor(message: string, status = 400, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** Tool parameters from outside (MCP servers, plugins) must be an object schema, or providers reject the request. */
export function objectSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object', properties: {} }
  const s = schema as Record<string, unknown>
  if (s.type !== 'object') return { type: 'object', properties: {} }
  const properties = s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties) ? s.properties : {}
  return { ...s, properties }
}
