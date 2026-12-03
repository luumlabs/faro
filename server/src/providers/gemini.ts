import { randomBytes } from 'node:crypto'
import { getJson, postWithRetry, readSSE } from './http.ts'
import { measuredCacheRead, ProviderError, busyInStream, type ChatMessage, type ChatRequest, type ModelInfo, type Provider, type ProviderConfig, type ReasoningLevel, type StreamEvent, type ToolCall, type Usage } from './types.ts'

/*
 * Google Gemini, through its own API (generativelanguage.googleapis.com, `streamGenerateContent`), not the
 * OpenAI-compatible layer: the native shape is the one that carries thought signatures, and the one that accepts
 * both ways in: an API key from AI Studio (`x-goog-api-key`) or the person's Google sign-in for her own Cloud
 * project (`Authorization: Bearer …` + `x-goog-user-project`, providers/google-oauth.ts).
 *
 * What the API demands, kept here:
 *  - Gemini 3 and 4 answer a function call with a `thoughtSignature` on the part; it must come back in that exact
 *    part on the next request or the API answers 400. The model's parts are kept verbatim in `meta.gemini_parts`
 *    and replayed as they were (as providers/anthropic.ts does with thinking blocks).
 *  - History written by another model has no signatures: the first call of such a step carries the documented
 *    placeholder that skips the check.
 *  - Parallel calls go back as «all the calls, then all the results»: the results of one step are one `user`
 *    content, never interleaved with the calls.
 *  - A tool's parameters are a subset of JSON Schema: what Gemini does not know is dropped before sending.
 *  - Caching is implicit (a repeated prefix is billed as cached); Faro keeps the prefix stable, nothing to set.
 */

/** The documented value for a function call the API did not sign (history from another model). */
export const UNSIGNED = 'skip_thought_signature_validator'

/**
 * A part of the model's reply as it is kept and sent back: only the fields a text or a function call has. Whatever
 * else a stream carries is not stored for replay.
 */
function keptPart(raw: Record<string, any>): Record<string, any> | undefined {
  const signature = typeof raw.thoughtSignature === 'string' ? { thoughtSignature: raw.thoughtSignature } : {}
  const call = raw.functionCall
  if (call && typeof call === 'object' && typeof call.name === 'string') {
    const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {}
    return { functionCall: { name: call.name, args, ...(typeof call.id === 'string' ? { id: call.id } : {}) }, ...signature }
  }
  if (typeof raw.text === 'string') return { text: raw.text, ...(raw.thought === true ? { thought: true } : {}), ...signature }
  return Object.keys(signature).length ? { text: '', ...signature } : undefined
}

type Part = Record<string, any>
type Content = { role: 'user' | 'model'; parts: Part[] }

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

/** What the model said, as the API wants it back: its own parts when Gemini wrote them, rebuilt otherwise. */
function modelParts(m: ChatMessage): Part[] {
  const called = new Map((m.toolCalls ?? []).map((c) => [c.id, c]))
  const raw = m.meta?.gemini_parts
  if (Array.isArray(raw) && raw.length) {
    // Replayed only as far as the message still stands: a call the turn let go has no result after it.
    const kept = (raw as Part[]).filter((p) => !p?.functionCall || called.has(String(p._id ?? ''))).map(({ _id, ...p }) => p)
    if (kept.some((p) => p.functionCall || (typeof p.text === 'string' && !p.thought))) return kept
  }
  const parts: Part[] = []
  if (m.content) parts.push({ text: m.content })
  let first = true
  for (const c of m.toolCalls ?? []) {
    parts.push({ functionCall: { name: c.name, args: parseArgs(c.arguments) }, ...(first ? { thoughtSignature: UNSIGNED } : {}) })
    first = false
  }
  if (!parts.length) parts.push({ text: ' ' })
  return parts
}

/** The id Gemini gave a call, when it gave one (it must come back on the result). */
function nativeId(messages: ChatMessage[], toolCallId: string | undefined): string | undefined {
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.meta?.gemini_parts)) continue
    const part = (m.meta!.gemini_parts as Part[]).find((p) => p?._id === toolCallId)
    if (part) return typeof part.functionCall?.id === 'string' ? part.functionCall.id : undefined
  }
  return undefined
}

export function toContents(messages: ChatMessage[]): Content[] {
  const out: Content[] = []
  const push = (role: Content['role'], parts: Part[]) => {
    const last = out[out.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else out.push({ role, parts })
  }
  for (const m of messages) {
    if (m.role === 'assistant') push('model', modelParts(m))
    else if (m.role === 'tool') {
      const id = nativeId(messages, m.toolCallId)
      push('user', [{ functionResponse: { name: m.toolName ?? 'tool', ...(id ? { id } : {}), response: { result: m.content || '' } } }])
    } else {
      const parts: Part[] = (m.images ?? []).map((img) => ({ inlineData: { mimeType: img.mime, data: img.data } }))
      parts.push({ text: m.content || ' ' })
      push('user', parts)
    }
  }
  return out
}

/** How deep a tool's schema may nest: deeper is cut to a plain string rather than followed (a hostile MCP tool). */
const MAX_SCHEMA_DEPTH = 16
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
/** An enum value as Gemini wants it (a string), or nothing for what is not a plain value. */
const enumText = (v: unknown): string | undefined => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined)

const KEEP = new Set(['type', 'description', 'properties', 'required', 'items', 'enum', 'anyOf', 'nullable', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'title'])

/** A tool's parameters in the subset of JSON Schema Gemini accepts; anything else would be a 400. */
export function toSchema(schema: unknown, depth = 0): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return depth ? { type: 'string' } : { type: 'object', properties: {} }
  if (depth > MAX_SCHEMA_DEPTH) return { type: 'string' }
  const s = schema as Record<string, any>
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(s)) {
    if (!KEEP.has(key)) continue
    if (key === 'properties' && value && typeof value === 'object') out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toSchema(v, depth + 1)]))
    else if (key === 'items') out.items = toSchema(value, depth + 1)
    else if (key === 'anyOf' && Array.isArray(value)) out.anyOf = value.map((v) => toSchema(v, depth + 1))
    else if (key === 'enum') {
      if (Array.isArray(value)) out.enum = value.map(enumText).filter((v): v is string => v !== undefined)
    } else if (key === 'required') {
      if (Array.isArray(value)) out.required = value.filter((v): v is string => typeof v === 'string')
    } else if (key === 'description' || key === 'title' || key === 'pattern') {
      if (typeof value === 'string') out[key] = value
    }
    else if (key === 'type' && Array.isArray(value)) {
      // ["string", "null"] is a nullable string.
      const kinds = value.filter((t) => t !== 'null')
      out.type = kinds[0] ?? 'string'
      if (kinds.length !== value.length) out.nullable = true
    } else out[key] = value
  }
  if (Array.isArray(s.oneOf) && !out.anyOf) out.anyOf = s.oneOf.map((v: unknown) => toSchema(v, depth + 1))
  if (has(s, 'const') && !out.enum && enumText(s.const) !== undefined) out.enum = [enumText(s.const)]
  if (!out.type && !out.anyOf) out.type = out.properties ? 'object' : out.items ? 'array' : 'string'
  // An enum is of strings for Gemini (an empty one says nothing); an object needs its properties named.
  if (Array.isArray(out.enum) && !out.enum.length) delete out.enum
  if (Array.isArray(out.enum) && out.type !== 'string') out.type = 'string'
  if (out.type === 'object' && !out.properties) out.properties = {}
  if (Array.isArray(out.required)) out.required = out.properties ? (out.required as string[]).filter((k) => has(out.properties as object, k)) : []
  if (Array.isArray(out.required) && !out.required.length) delete out.required
  return out
}

/** How much to think, in each family's own words (ai.google.dev/gemini-api/docs/thinking). */
export function thinkingConfig(model: string, level: ReasoningLevel): Record<string, unknown> {
  const id = model.toLowerCase()
  if (/^gemini-2\.5/.test(id)) {
    const budget = level === 'off' ? (/pro/.test(id) ? 128 : 0) : level === 'minimal' || level === 'low' ? 1024 : level === 'medium' ? 8192 : 24576
    return { thinkingBudget: budget, includeThoughts: budget > 0 }
  }
  if (/^gemini-2/.test(id)) return {}
  // Gemini 4 and 3.8 Flash cannot go below «low»; the other 3.x models have «minimal», which is their «off».
  const floor = /^gemini-(4|3\.8-flash)/.test(id) ? 'low' : 'minimal'
  const thinkingLevel = level === 'off' || level === 'minimal' ? floor : level === 'low' ? 'low' : level === 'medium' ? 'medium' : 'high'
  return { thinkingLevel, includeThoughts: true }
}

function headers(cfg: ProviderConfig): Record<string, string> {
  const token = typeof cfg.extra.accessToken === 'string' ? cfg.extra.accessToken : ''
  if (token) return { authorization: `Bearer ${token}`, ...(typeof cfg.extra.project === 'string' && cfg.extra.project ? { 'x-goog-user-project': cfg.extra.project } : {}) }
  return { 'x-goog-api-key': cfg.apiKey ?? '' }
}

const base = (cfg: ProviderConfig) => cfg.baseUrl.replace(/\/$/, '')

async function* chat(req: ChatRequest, cfg: ProviderConfig): AsyncGenerator<StreamEvent> {
  const thinking = thinkingConfig(req.model, req.reasoning)
  const payload: Record<string, any> = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: toContents(req.messages),
    generationConfig: {
      ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}),
      ...(Object.keys(thinking).length ? { thinkingConfig: thinking } : {}),
      ...(req.json ? { responseMimeType: 'application/json' } : {}),
    },
  }
  if (req.tools.length) {
    payload.tools = [{
      functionDeclarations: req.tools.map((t) => {
        // A tool whose schema cannot be read (a hostile or broken connector) is offered with no parameters, so one
        // bad tool never takes every call of the agent down with it.
        let parameters: Record<string, unknown>
        try { parameters = toSchema(t.parameters) } catch { parameters = { type: 'object', properties: {} } }
        return { name: t.name, description: t.description, parameters }
      }),
    }]
    // The closing reply of a turn: the declarations stay (the implicit cache matches on them) and calling is off.
    if (req.toolChoice === 'none') payload.toolConfig = { functionCallingConfig: { mode: 'NONE' } }
  }

  const res = await postWithRetry(
    `${base(cfg)}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`,
    { headers: { 'content-type': 'application/json', ...headers(cfg) }, body: JSON.stringify(payload), signal: req.signal, beforeSend: req.beforeSend },
    req.onRetry,
  )
  if (!res.body) throw new ProviderError('Respuesta vacía de Gemini')

  const parts: Part[] = []
  const toolCalls: ToolCall[] = []
  const usage: Usage = { input: 0, output: 0, cachedInput: 0 }
  let reportedInput: unknown
  let reportedCached: unknown
  let candidateTokens = 0
  let text = ''
  let reasoning = ''
  let finish = ''
  for await (const sse of readSSE(res.body, { signal: req.signal, idleMs: req.idleMs })) {
    let ev: any
    try {
      ev = JSON.parse(sse.data)
    } catch {
      continue
    }
    // What is not an object is not an event (a hostile or broken stream): skipped, never dereferenced.
    if (!ev || typeof ev !== 'object') continue
    if (ev.error) {
      const message = String(ev.error.message ?? 'Error de Gemini')
      // UNAVAILABLE and INTERNAL inside the stream: the model is busy or failed, nothing of this reply has run.
      if (busyInStream(ev.error.status, ev.error.code)) throw new ProviderError(message, Number(ev.error.code) || undefined, true, 'stream_busy')
      throw new ProviderError(message, Number(ev.error.code) || undefined, ev.error.status === 'RESOURCE_EXHAUSTED')
    }
    const u = ev.usageMetadata
    if (u && typeof u === 'object') {
      // Counts are what the cost is computed from: only real, finite, non-negative numbers are believed.
      const count = (v: unknown, or: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e12 ? Math.floor(v) : or)
      usage.input = count(u.promptTokenCount, usage.input)
      if (u.promptTokenCount !== undefined) reportedInput = u.promptTokenCount
      if (u.cachedContentTokenCount !== undefined) reportedCached = u.cachedContentTokenCount
      usage.cacheReadReported = measuredCacheRead(reportedCached, reportedInput)
      usage.cachedInput = Math.min(count(reportedCached, 0), usage.input)
      const thoughts = count(u.thoughtsTokenCount, usage.reasoningTokens ?? 0)
      if (thoughts || usage.reasoningTokens !== undefined) usage.reasoningTokens = thoughts
      candidateTokens = count(u.candidatesTokenCount, candidateTokens)
      usage.output = candidateTokens + thoughts
    }
    const candidate = Array.isArray(ev.candidates) ? ev.candidates[0] : undefined
    const incoming = Array.isArray(candidate?.content?.parts) ? (candidate.content.parts as unknown[]).filter((p): p is Part => !!p && typeof p === 'object') : []
    for (const raw of incoming) {
      const p = keptPart(raw)
      if (!p) continue
      if (p.functionCall) {
        const call: ToolCall = { id: `call_${randomBytes(9).toString('base64url')}`, name: String(p.functionCall.name ?? ''), arguments: JSON.stringify(p.functionCall.args ?? {}) }
        toolCalls.push(call)
        parts.push({ ...p, _id: call.id })
        yield { type: 'tool_call', id: call.id, name: call.name }
      } else if (typeof p.text === 'string') {
        if (p.thought) {
          reasoning += p.text
          if (p.text) yield { type: 'reasoning', delta: p.text }
        } else {
          text += p.text
          if (p.text) yield { type: 'text', delta: p.text }
        }
        // Streamed text arrives in pieces: consecutive pieces of the same kind are one part (a signature rides on
        // the last one and stays with it).
        const last = parts[parts.length - 1]
        if (last && typeof last.text === 'string' && !last.functionCall && !!last.thought === !!p.thought && !last.thoughtSignature) parts[parts.length - 1] = { ...last, ...p, text: last.text + p.text }
        else parts.push({ ...p })
      } else if (p.thoughtSignature) parts.push({ ...p })
    }
    if (candidate?.finishReason) finish = String(candidate.finishReason)
    // The request itself was refused (a safety block on the prompt): there is no candidate to wait for.
    if (ev.promptFeedback?.blockReason) throw new ProviderError(`Gemini no respondió: ${ev.promptFeedback.blockReason}`, 400)
  }
  // Complete only with a finish reason: a stream that just stops is cut.
  if (!finish) throw new ProviderError('La respuesta de Gemini se cortó antes de terminar', undefined, true, 'stream_incomplete')
  if (!toolCalls.length && !text && !['STOP', 'MAX_TOKENS'].includes(finish)) throw new ProviderError(`Gemini no respondió: ${finish}`, 400)

  yield {
    type: 'done',
    finishReason: toolCalls.length ? 'tool_calls' : finish === 'MAX_TOKENS' ? 'length' : 'stop',
    usage,
    message: { role: 'assistant', content: text, reasoning: reasoning || undefined, toolCalls: toolCalls.length ? toolCalls : undefined, meta: { gemini_parts: parts } },
  }
}

/**
 * List prices in USD per million tokens (ai.google.dev/gemini-api/docs/pricing, read 10 Nov 2026), so a spending cap
 * can count these models. Google announced introductory prices with an end date: before it, the lower one applies.
 * The free tier costs nothing, but there Google may use what is sent to improve its products.
 */
const PRICES: { match: RegExp; price: NonNullable<ModelInfo['pricing']>; intro?: { until: string; price: NonNullable<ModelInfo['pricing']> } }[] = [
  { match: /^gemini-4-(carbon|argon)/, price: { input: 4, cachedInput: 0.2, output: 20 }, intro: { until: '2026-12-01', price: { input: 2, cachedInput: 0.1, output: 10 } } },
  { match: /^gemini-3\.[68]-flash(?!-lite)/, price: { input: 1.5, cachedInput: 0.15, output: 7.5 }, intro: { until: '2027-01-01', price: { input: 0.75, cachedInput: 0.075, output: 3.75 } } },
  { match: /^gemini-3\.5-flash-lite/, price: { input: 0.3, cachedInput: 0.03, output: 2.5 } },
]

export function geminiPrice(model: string, at = new Date()): ModelInfo['pricing'] {
  const row = PRICES.find((p) => p.match.test(model))
  if (!row) return undefined
  return row.intro && at.toISOString() < row.intro.until ? row.intro.price : row.price
}

// Text models that hold a conversation with tools; the rest of the family (images, voice, live, embeddings) is not for this.
const NOT_CHAT = /image|tts|live|audio|embedding|transcribe|robotics|computer-use|omni|veo|imagen|aqa|gemma/

export const PREFERRED_GEMINI = 'gemini-3.8-flash'

async function models(cfg: ProviderConfig): Promise<ModelInfo[]> {
  const out: ModelInfo[] = []
  let pageToken = ''
  for (let page = 0; page < 5; page++) {
    const body = await getJson(`${base(cfg)}/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, headers(cfg))
    for (const m of body.models ?? []) {
      const id = String(m.name ?? '').replace(/^models\//, '')
      if (!/^gemini-/.test(id) || NOT_CHAT.test(id) || !(m.supportedGenerationMethods ?? []).includes('generateContent')) continue
      const pricing = geminiPrice(id)
      out.push({ id, label: m.displayName ?? id, context: m.inputTokenLimit, vision: true, tools: true, reasoning: !/^gemini-2\.0/.test(id), ...(pricing ? { pricing } : {}) })
    }
    pageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : ''
    if (!pageToken) break
  }
  return out
}

export const gemini: Provider = {
  id: 'google',
  label: 'Google Gemini',
  auth: 'api-key',
  defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  keyUrl: 'https://aistudio.google.com/apikey',
  description: 'Gemini con una llave de Google AI Studio, o entrando con Google en tu propio proyecto de Google Cloud.',
  cacheStrategy: 'Caché implícita por prefijo; Faro mantiene el prefijo idéntico entre turnos.',
  chat,
  models,
}
