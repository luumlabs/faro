import { ProviderError, type StreamEvent } from './types.ts'
import { sleep } from '../util.ts'

export interface SSEMessage {
  event?: string
  data: string
}

/** A started stream that sends no bytes for this long is hung (stream_idle). */
/** The longest single line of a stream (one event's data): far above any real one, images in tool results included. */
const MAX_SSE_LINE = 32 * 1024 * 1024
export const STREAM_IDLE_MS = 90_000
/** A stream that sends only keep-alive comments for this long is hung too (a provider queues a request a few minutes at most). */
export const STREAM_STALL_MS = 5 * 60_000

export interface SSEOptions {
  signal?: AbortSignal
  idleMs?: number
  stallMs?: number
}

const TIMEOUT = Symbol('timeout')

/**
 * Minimal, spec-following server-sent-events reader. A stream that breaks after it started is never mistaken for a
 * finished reply: a dropped connection is `stream_cut`, and a stream that goes quiet is `stream_idle` (no bytes for
 * `idleMs`, or only keep-alive comments for `stallMs`). Both are retryable: nothing of a broken reply ran yet.
 */
export async function* readSSE(body: ReadableStream<Uint8Array>, opts: SSEOptions = {}): AsyncGenerator<SSEMessage> {
  const idleMs = Math.max(1000, opts.idleMs ?? STREAM_IDLE_MS)
  const stallMs = Math.max(idleMs, opts.stallMs ?? STREAM_STALL_MS)
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  let event: string | undefined
  let lastEvent = Date.now()
  let finished = false
  try {
    while (true) {
      const wait = Math.min(idleMs, stallMs - (Date.now() - lastEvent))
      let timer: NodeJS.Timeout | undefined
      const next = wait <= 0 ? TIMEOUT : await Promise.race([reader.read(), new Promise<typeof TIMEOUT>((resolve) => (timer = setTimeout(() => resolve(TIMEOUT), wait)))]).finally(() => clearTimeout(timer))
      if (next === TIMEOUT) {
        const quiet = Math.round((Date.now() - lastEvent) / 1000)
        throw new ProviderError(`El modelo dejó de enviar la respuesta (${quiet} s sin datos)`, undefined, true, 'stream_idle')
      }
      if (next.done) break
      buffer += decoder.decode(next.value, { stream: true })
      // A line that never ends is not a reply: a hostile or broken stream cannot grow memory without bound.
      if (buffer.length > MAX_SSE_LINE && buffer.indexOf('\n') < 0) throw new ProviderError('La respuesta del modelo llegó mal formada (una línea sin fin)', undefined, false)
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          if (data.length) {
            lastEvent = Date.now()
            yield { event, data: data.join('\n') }
          }
          data = []
          event = undefined
          continue
        }
        if (line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        let value = colon < 0 ? '' : line.slice(colon + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'data') data.push(value)
        else if (field === 'event') event = value
      }
    }
    finished = true
  } catch (e: any) {
    if (e instanceof ProviderError || opts.signal?.aborted) throw e
    // The connection dropped mid-reply («terminated», a reset, a socket closed): what arrived is not the reply.
    throw new ProviderError(`Se cortó la conexión a mitad de la respuesta (${String(e?.cause?.code ?? e?.message ?? e).slice(0, 80)})`, undefined, true, 'stream_cut')
  } finally {
    // Left early (the caller saw [DONE], or failed): the connection is released, never left reading.
    if (!finished) void reader.cancel().catch(() => undefined)
  }
  if (data.length) yield { event, data: data.join('\n') }
}

export function errorMessage(body: unknown, fallback: string): string {
  if (!body || typeof body !== 'object') return typeof body === 'string' && body ? body.slice(0, 500) : fallback
  const b = body as any
  if (typeof b.error === 'string') return b.error
  if (b.error?.message) return String(b.error.message)
  if (b.message) return String(b.message)
  if (b.detail) return typeof b.detail === 'string' ? b.detail : JSON.stringify(b.detail)
  return fallback
}

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])

function retryDelay(res: Response | undefined, attempt: number): number {
  const base = Math.min(30_000, 1000 * 2 ** attempt) + Math.random() * 500
  if (!res) return base
  const after = res.headers.get('retry-after')
  if (after) {
    const seconds = Number(after)
    if (Number.isFinite(seconds)) return Math.min(60_000, seconds * 1000)
    const date = Date.parse(after)
    if (Number.isFinite(date)) return Math.min(60_000, Math.max(0, date - Date.now()))
  }
  // Venice reports reset as unix milliseconds.
  const reset = Number(res.headers.get('x-ratelimit-reset-requests'))
  if (Number.isFinite(reset) && reset > Date.now()) return Math.min(60_000, reset - Date.now())
  return base
}

/** What a fetch that never got a connection reports (undici puts it in `cause`): the request cannot have left. */
const CONNECT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT'])

/** True when a failed fetch never reached the provider (offline, no DNS, refused, no route), so nothing can have been billed. */
export function connectFailed(error: unknown): boolean {
  for (let e: any = error, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (typeof e.code === 'string' && CONNECT_CODES.has(e.code)) return true
    // A Happy-Eyeballs failure lists every address it tried; each one has to be a connect failure.
    if (Array.isArray(e.errors) && e.errors.length && e.errors.every((x: unknown) => connectFailed(x))) return true
  }
  return false
}

/** Upper bound on waiting for provider HTTP response headers (prevents 20-minute socket hangs). */
const HEADERS_TIMEOUT_MS = 90_000
/** Upper bound on reading a non-stream error/JSON body from a provider. */
const BODY_TIMEOUT_MS = 30_000
/** Maximum size of JSON metadata responses (e.g. /models). */
const MAX_JSON_BYTES = 10 * 1024 * 1024

function withTimeout(parent: AbortSignal | undefined, ms: number): AbortSignal {
  return parent ? AbortSignal.any([parent, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
}

async function readTextBounded(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const abort = () => void reader.cancel().catch(() => undefined)
  if (signal?.aborted) {
    abort()
    throw signal.reason ?? new Error('Aborted')
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const remaining = maxBytes - total
      if (remaining <= 0) {
        abort()
        break
      }
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
      total += Math.min(value.byteLength, remaining)
      if (total >= maxBytes) {
        abort()
        break
      }
    }
  } finally {
    signal?.removeEventListener('abort', abort)
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    combined.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(combined)
}

/**
 * POST with retries on transient failures. Retries happen only before any response body is consumed, so a
 * stream is never duplicated. `onRetry` lets callers surface the wait in the UI.
 */
export async function postWithRetry(
  url: string,
  init: { headers: Record<string, string>; body: string; signal?: AbortSignal; beforeSend?: () => void; onResponse?: (res: Response) => void },
  onRetry?: (e: Extract<StreamEvent, { type: 'retry' }>) => void,
  attempts = 4,
): Promise<Response> {
  let lastError: unknown
  // Some attempt may have reached the provider (a drop after sending, a read timeout): it may have been billed.
  let reached = false
  for (let attempt = 0; attempt < attempts; attempt++) {
    let res: Response | undefined
    // Outside the network-error catch: revoked scope must not become a retry.
    init.beforeSend?.()
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: init.headers,
        body: init.body,
        redirect: 'error',
        signal: withTimeout(init.signal, HEADERS_TIMEOUT_MS),
      })
    } catch (error) {
      if (init.signal?.aborted) throw error
      if (!connectFailed(error)) reached = true
      lastError = error
    }
    if (res) {
      try {
        init.onResponse?.(res)
      } catch {}
    }
    if (res?.ok) return res
    if (res && !RETRYABLE.has(res.status)) {
      const text = await readTextBounded(res, 256 * 1024, withTimeout(init.signal, BODY_TIMEOUT_MS)).catch(() => '')
      let parsed: unknown = text
      try {
        parsed = JSON.parse(text)
      } catch {}
      throw Object.assign(new ProviderError(errorMessage(parsed, `HTTP ${res.status}`), res.status, false), { possiblyBilled: reached })
    }
    if (res) {
      const text = await readTextBounded(res, 256 * 1024, withTimeout(init.signal, BODY_TIMEOUT_MS)).catch(() => '')
      let parsed: unknown = text
      try {
        parsed = JSON.parse(text)
      } catch {}
      lastError = new ProviderError(errorMessage(parsed, `HTTP ${res.status}`), res.status, true)
    }
    if (attempt === attempts - 1) break
    const waitMs = retryDelay(res, attempt)
    onRetry?.({ type: 'retry', attempt: attempt + 1, attempts, waitMs, status: res?.status, reason: lastError instanceof Error ? lastError.message : String(lastError) })
    await sleep(waitMs, init.signal)
  }
  if (lastError instanceof ProviderError) throw Object.assign(lastError, { possiblyBilled: reached })
  // 'no_connection': every attempt failed before a connection, so the call is released, not kept as maybe billed (providers/service.ts).
  throw new ProviderError(lastError instanceof Error ? lastError.message : 'Network error', undefined, true, reached ? undefined : 'no_connection')
}

export async function getJson(url: string, headers: Record<string, string>): Promise<any> {
  const signal = AbortSignal.timeout(20_000)
  const res = await fetch(url, { headers, redirect: 'error', signal })
  const text = await readTextBounded(res, MAX_JSON_BYTES, signal)
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {}
  if (!res.ok) throw new ProviderError(errorMessage(body, `HTTP ${res.status}`), res.status)
  return body
}
