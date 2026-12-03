import { getJson, postWithRetry, readSSE, errorMessage } from './http.ts'
import { isTokenCount, measuredCacheRead, ProviderError, refusedReply, busyInStream, type ChatMessage, type ChatRequest, type Provider, type StreamEvent, type ToolCall, type Usage } from './types.ts'
import { noteProviderResponse } from '../services/model-usage-state.ts'

/*
 * Native Anthropic Messages API. Prompt caching is explicit here: Faro places cache_control breakpoints on the
 * last tool, the system prompt and the newest user turn, so each request reads the previous turn's prefix
 * from cache. Thinking blocks (with signatures) are kept verbatim in message meta and replayed on tool loops.
 */

const BUDGET: Record<string, number> = { minimal: 1024, low: 2048, medium: 4096, high: 8000, xhigh: 16000, max: 24000 }
const EPHEMERAL = { type: 'ephemeral' }
// How a reply ends when the prompt plus its room to answer filled the model's window (newer models answer up to it).
const WINDOW_FULL = 'model_context_window_exceeded'

function userBlocks(m: ChatMessage): any[] {
  const blocks: any[] = []
  for (const img of m.images ?? []) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } })
  blocks.push({ type: 'text', text: m.content || ' ' })
  return blocks
}

function assistantBlocks(m: ChatMessage): any[] {
  const raw = m.meta?.anthropic_content
  if (Array.isArray(raw) && raw.length) {
    // The verbatim blocks are replayed only as far as the message still stands: a tool_use the turn let go (a closing
    // reply after endTurn, agents/runtime.ts) has no tool_result after it, and the API rejects the whole request.
    const called = new Set((m.toolCalls ?? []).map((c) => c.id))
    const kept = raw.filter((b: any) => b?.type !== 'tool_use' || called.has(b.id))
    if (kept.length === raw.length) return raw
    // Thinking alone is not a reply: without words or calls left, the plain message below is sent instead.
    if (kept.some((b: any) => b?.type === 'text' || b?.type === 'tool_use')) return kept
  }
  const blocks: any[] = []
  if (m.content) blocks.push({ type: 'text', text: m.content })
  for (const c of m.toolCalls ?? []) {
    let input: unknown = {}
    try {
      input = JSON.parse(c.arguments || '{}')
    } catch {}
    blocks.push({ type: 'tool_use', id: c.id, name: c.name, input })
  }
  if (!blocks.length) blocks.push({ type: 'text', text: ' ' })
  return blocks
}

function toWire(messages: ChatMessage[]): any[] {
  const out: { role: 'user' | 'assistant'; content: any[] }[] = []
  const push = (role: 'user' | 'assistant', blocks: any[]) => {
    const last = out[out.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else out.push({ role, content: blocks })
  }
  for (const m of messages) {
    if (m.role === 'user') push('user', userBlocks(m))
    else if (m.role === 'assistant') push('assistant', assistantBlocks(m))
    else push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || ' ' }])
  }
  const lastUser = [...out].reverse().find((m) => m.role === 'user')
  if (lastUser?.content.length) lastUser.content[lastUser.content.length - 1] = { ...lastUser.content[lastUser.content.length - 1], cache_control: EPHEMERAL }
  return out
}

export interface AnthropicChatOpts {
  /** Override messages endpoint URL (defaults to `${cfg.baseUrl}/v1/messages`). */
  endpoint?: string
  /** Override request headers (defaults to `x-api-key` + `anthropic-version`). */
  headers?: Record<string, string>
  /** Provider id recorded for usage/rate-limit tracking (defaults to `'anthropic'`). */
  providerId?: string
}

export async function* anthropicChat(req: ChatRequest, cfg: { apiKey?: string; baseUrl: string }, opts: AnthropicChatOpts = {}): AsyncGenerator<StreamEvent> {
  const budget = req.reasoning === 'off' ? 0 : (BUDGET[req.reasoning] ?? 8000)
  const payload: Record<string, any> = {
    model: req.model,
    system: [{ type: 'text', text: req.system, cache_control: EPHEMERAL }],
    messages: toWire(req.messages),
    max_tokens: Math.max(req.maxTokens ?? 16_000, budget + 4096),
    stream: true,
  }
  // `req.toolChoice` is not sent here: on this API a different tool_choice invalidates the cached messages, so the
  // closing reply of a turn keeps `auto` and whatever it still calls is let go (agents/runtime.ts).
  if (req.tools.length) {
    payload.tools = req.tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(i === req.tools.length - 1 ? { cache_control: EPHEMERAL } : {}),
    }))
  }
  const adaptive = /claude-(opus|sonnet|haiku|fable|mythos)-5|claude-(opus|sonnet)-4-[6-9]/.test(req.model)
  if (adaptive && budget) {
    payload.thinking = { type: 'adaptive' }
    payload.output_config = { effort: req.reasoning === 'max' && !/opus|fable|mythos/.test(req.model) ? 'high' : req.reasoning }
  } else if (budget) payload.thinking = { type: 'enabled', budget_tokens: budget }

  const endpoint = opts.endpoint ?? `${cfg.baseUrl.replace(/\/$/, '')}/v1/messages`
  const providerId = opts.providerId ?? 'anthropic'
  const headers = opts.headers ?? { 'content-type': 'application/json', 'x-api-key': cfg.apiKey ?? '', 'anthropic-version': '2023-06-01' }

  const res = await postWithRetry(
    endpoint,
    {
      headers,
      body: JSON.stringify(payload),
      signal: req.signal,
      beforeSend: req.beforeSend,
      onResponse: (r) => noteProviderResponse(providerId, r.headers, { model: req.model, status: r.status }),
    },
    req.onRetry,
  )
  if (!res.body) throw new ProviderError('Respuesta vacía de Anthropic')

  const blocks: any[] = []
  const usage: Usage = { input: 0, output: 0, cachedInput: 0, cacheWrite: 0 }
  let freshInput: number | undefined
  let reportedCached: number | undefined
  const readUsage = (u: any) => {
    if (!u) return
    if (isTokenCount(u.input_tokens)) freshInput = u.input_tokens
    if (isTokenCount(u.cache_read_input_tokens)) reportedCached = u.cache_read_input_tokens
    if (isTokenCount(u.cache_creation_input_tokens)) usage.cacheWrite = u.cache_creation_input_tokens
    if (isTokenCount(u.output_tokens)) usage.output = u.output_tokens
    usage.cachedInput = reportedCached ?? 0
    usage.input = (freshInput ?? 0) + usage.cachedInput + (usage.cacheWrite ?? 0)
    usage.cacheReadReported = freshInput !== undefined && measuredCacheRead(reportedCached, usage.input)
  }
  let stop = 'end_turn'
  // Complete only with message_stop (or a stop reason): a stream that just stops is cut.
  let ended = false
  for await (const sse of readSSE(res.body, { signal: req.signal, idleMs: req.idleMs })) {
    let ev: any
    try {
      ev = JSON.parse(sse.data)
    } catch {
      continue
    }
    switch (ev.type) {
      case 'message_start':
        readUsage(ev.message?.usage)
        break
      case 'content_block_start': {
        const b = { ...ev.content_block }
        if (b.type === 'tool_use') {
          b._json = ''
          yield { type: 'tool_call', id: b.id, name: b.name }
        }
        blocks[ev.index] = b
        break
      }
      case 'content_block_delta': {
        const b = blocks[ev.index]
        const d = ev.delta
        if (!b) break
        if (d.type === 'text_delta') {
          b.text = (b.text ?? '') + d.text
          yield { type: 'text', delta: d.text }
        } else if (d.type === 'thinking_delta') {
          b.thinking = (b.thinking ?? '') + d.thinking
          yield { type: 'reasoning', delta: d.thinking }
        } else if (d.type === 'signature_delta') b.signature = (b.signature ?? '') + d.signature
        else if (d.type === 'input_json_delta') b._json += d.partial_json
        break
      }
      case 'content_block_stop': {
        const b = blocks[ev.index]
        if (b?.type === 'tool_use') b._done = true
        break
      }
      case 'message_stop':
        ended = true
        break
      case 'message_delta':
        if (ev.delta?.stop_reason) {
          stop = ev.delta.stop_reason
          ended = true
        }
        readUsage(ev.usage)
        break
      case 'error':
        // overloaded_error and api_error after a 200: the same transient trouble as a 529/500 before the stream opened.
        if (busyInStream(ev.error?.type)) throw new ProviderError(errorMessage(ev, 'Error de Anthropic'), undefined, true, 'stream_busy')
        throw new ProviderError(errorMessage(ev, 'Error de Anthropic'), undefined, false)
    }
  }
  if (!ended) throw new ProviderError('La respuesta de Anthropic se cortó antes de terminar', undefined, true, 'stream_incomplete')

  const toolCalls: ToolCall[] = []
  const raw: any[] = []
  let text = ''
  let reasoning = ''
  for (const b of blocks.filter(Boolean)) {
    if (b.type === 'tool_use') {
      // A call the full window or max_tokens cut off half way never finished its arguments: let go, not sent on to fail again.
      const cut = stop === WINDOW_FULL || stop === 'max_tokens'
      if (cut && !b._done) continue
      const args = b._json || '{}'
      let input: unknown = {}
      try {
        const parsed = JSON.parse(args)
        input = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      } catch {
        if (cut) continue
      }
      toolCalls.push({ id: b.id, name: b.name, arguments: args })
      raw.push({ type: 'tool_use', id: b.id, name: b.name, input })
    } else if (b.type === 'text') {
      text += b.text ?? ''
      raw.push({ type: 'text', text: b.text ?? '' })
    } else if (b.type === 'thinking') {
      reasoning += b.thinking ?? ''
      raw.push({ type: 'thinking', thinking: b.thinking ?? '', signature: b.signature ?? '' })
    } else if (b.type === 'redacted_thinking') raw.push(b)
  }
  // A refusal with nothing else: its words stand in, so the reply is never blank.
  if (stop === 'refusal' && !text.trim() && !toolCalls.length) {
    text = refusedReply()
    raw.push({ type: 'text', text })
    yield { type: 'text', delta: text }
  }
  yield {
    type: 'done',
    // Keep the full-window reason: the runtime makes room before continuing the cut reply.
    finishReason: stop === 'tool_use' ? 'tool_calls' : stop,
    usage,
    message: {
      role: 'assistant',
      content: text,
      reasoning: reasoning || undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      meta: { anthropic_content: raw },
    },
  }
}

export const anthropic: Provider = {
  id: 'anthropic',
  label: 'Anthropic',
  auth: 'api-key',
  defaultBaseUrl: 'https://api.anthropic.com',
  keyUrl: 'https://console.anthropic.com/settings/keys',
  description: 'Claude con API key de la Console de Anthropic.',
  cacheStrategy: 'Breakpoints cache_control explícitos en herramientas, system prompt y último mensaje: cada turno lee el prefijo del anterior.',
  chat: (req, cfg) => anthropicChat(req, cfg),
  async models(cfg) {
    const body = await getJson(`${cfg.baseUrl.replace(/\/$/, '')}/v1/models?limit=100`, {
      'x-api-key': cfg.apiKey ?? '',
      'anthropic-version': '2023-06-01',
    })
    return (body.data ?? []).map((m: any) => ({ id: m.id, label: m.display_name ?? m.id, vision: true, tools: true, reasoning: true }))
  },
}
