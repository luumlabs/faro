import { getJson, postWithRetry, readSSE, errorMessage } from './http.ts'
import { noteProviderResponse, usageGeneration } from '../services/model-usage-state.ts'
import {
  ProviderError,
  refusedReply,
  busyInStream,
  measuredCacheRead,
  type ChatMessage,
  type ChatRequest,
  type ModelInfo,
  type Provider,
  type ProviderConfig,
  type ProviderInfo,
  type StreamEvent,
  type ToolCall,
  type Usage,
} from './types.ts'
import { id } from '../util.ts'

/**
 * Per-provider differences on top of the OpenAI chat-completions wire format. Every provider that speaks
 * that format is this adapter plus a small Quirks object.
 */
export interface Quirks {
  /** Extra request headers; `req` is absent when only the model list is asked for. */
  headers?(cfg: ProviderConfig, req?: ChatRequest): Record<string, string>
  /** Extra top-level request fields: reasoning switches, cache keys, provider-specific objects. */
  body?(req: ChatRequest, cfg: ProviderConfig): Promise<Record<string, unknown>> | Record<string, unknown>
  /** Extra fields on assistant messages sent back in history (reasoning that must be echoed). */
  assistant?(m: ChatMessage, req: ChatRequest): Record<string, unknown>
  /** Last-moment payload edits, e.g. adding cache_control breakpoints. */
  transform?(payload: Record<string, any>, req: ChatRequest): void
  /** Whether to send tools for this model at all. */
  toolsSupported?(req: ChatRequest, cfg: ProviderConfig): Promise<boolean> | boolean
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
}

function toWireMessages(req: ChatRequest, quirks: Quirks, toolsOn: boolean): any[] {
  const out: any[] = [{ role: 'system', content: req.system }]
  for (const m of req.messages) {
    if (m.role === 'user') {
      if (m.images?.length) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: m.content },
            ...m.images.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } })),
          ],
        })
      } else out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const msg: any = { role: 'assistant', content: m.content || (m.toolCalls?.length ? null : '') }
      if (m.toolCalls?.length && toolsOn) {
        msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments || '{}' } }))
      } else if (m.toolCalls?.length) {
        // Model without tool support now (agent switched models): flatten the calls into prose.
        msg.content = `${m.content}\n\n${m.toolCalls.map((c) => `[usé la herramienta ${c.name}]`).join('\n')}`.trim()
      }
      Object.assign(msg, quirks.assistant?.(m, req) ?? {})
      out.push(msg)
    } else if (m.role === 'tool') {
      if (toolsOn) out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content })
      else out.push({ role: 'user', content: `[resultado de ${m.toolName}]\n${m.content}` })
    }
  }
  return out
}

function mergeReasoningDetails(acc: any[], incoming: any[]) {
  for (const d of incoming) {
    const index = typeof d?.index === 'number' ? d.index : acc.length
    const existing = acc.find((x) => x.index === index && x.type === d.type)
    if (!existing) {
      acc.push({ ...d, index })
      continue
    }
    for (const field of ['text', 'summary', 'data']) {
      if (typeof d[field] === 'string') existing[field] = (existing[field] ?? '') + d[field]
    }
    if (d.signature) existing.signature = d.signature
  }
}

/**
 * Token counts and cost from an OpenAI-style `usage`, in every dialect the gateways speak:
 *  - cache reads: DeepSeek `prompt_cache_hit_tokens`; OpenAI, OpenRouter, Venice, xAI, Groq
 *    `prompt_tokens_details.cached_tokens`; Anthropic-style `cache_read_input_tokens`;
 *  - cache writes (billed above the input price on Claude and GPT-5.6+): OpenRouter
 *    `prompt_tokens_details.cache_write_tokens`, Venice `prompt_tokens_details.cache_creation_input_tokens`;
 *  - `cost`: what the gateway charged (OpenRouter). With her own upstream key there (`is_byok`) that is only the
 *    gateway's fee, and the upstream's charge comes apart in `cost_details.upstream_inference_cost`.
 * `input` counts every input token, cached and written ones too (providers/prices.ts costOf relies on it).
 */
export function usageFrom(raw: any): Usage {
  if (!raw) return { input: 0, output: 0, cachedInput: 0 }
  const details = raw.prompt_tokens_details ?? {}
  const reported = raw.prompt_cache_hit_tokens ?? details.cached_tokens ?? raw.cache_read_input_tokens
  const cached = reported ?? 0
  const written = details.cache_write_tokens ?? details.cache_creation_input_tokens ?? raw.cache_creation_input_tokens
  let cost = typeof raw.cost === 'number' ? raw.cost : typeof raw.cost?.usd === 'number' ? raw.cost.usd : undefined
  const upstream = raw.cost_details?.upstream_inference_cost
  if (cost !== undefined && raw.is_byok === true && typeof upstream === 'number' && upstream > 0) cost += upstream
  // Anthropic's own counting, passed through by a gateway: there `input_tokens` leaves the cached ones out.
  const apart = raw.prompt_tokens === undefined && (raw.cache_read_input_tokens !== undefined || raw.cache_creation_input_tokens !== undefined)
  const input = raw.prompt_tokens ?? (raw.input_tokens ?? 0) + (apart ? cached + (typeof written === 'number' ? written : 0) : 0)
  return {
    input,
    cacheReadReported: typeof (raw.prompt_tokens ?? raw.input_tokens) === 'number' && measuredCacheRead(reported, input),
    output: raw.completion_tokens ?? raw.output_tokens ?? 0,
    cachedInput: cached,
    cacheWrite: typeof written === 'number' ? written : undefined,
    reasoningTokens: raw.completion_tokens_details?.reasoning_tokens ?? undefined,
    costUsd: cost,
  }
}

// Streaming gateways may send cumulative counters on separate frames. Retain only the fields used for
// accounting, and let the last explicit value replace an earlier one, including zero.
function mergeUsage(target: Record<string, any>, source: Record<string, any>, fields: string[]) {
  for (const key of fields) if (source?.[key] != null) target[key] = source[key]
}

export async function* openAICompatChat(req: ChatRequest, cfg: ProviderConfig, quirks: Quirks, providerId?: string): AsyncGenerator<StreamEvent> {
  const toolsOn = req.tools.length > 0 && (quirks.toolsSupported ? await quirks.toolsSupported(req, cfg) : true)
  const payload: Record<string, any> = {
    model: req.model,
    messages: toWireMessages(req, quirks, toolsOn),
    stream: true,
    stream_options: { include_usage: true },
  }
  if (toolsOn) {
    payload.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
    // 'none' closes a turn with the tool list still in place: the cached prefix (tools, system, history) is kept.
    payload.tool_choice = req.toolChoice ?? 'auto'
  }
  if (req.maxTokens) payload[quirks.maxTokensField ?? 'max_tokens'] = req.maxTokens
  if (req.json) payload.response_format = { type: 'json_object' }
  Object.assign(payload, (await quirks.body?.(req, cfg)) ?? {})
  quirks.transform?.(payload, req)

  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream', ...(quirks.headers?.(cfg, req) ?? {}) }
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
  // The key this call goes out with, as the usage cache counts it: an answer that comes back after she changed it
  // says nothing of the new account.
  const generation = providerId ? usageGeneration(providerId) : undefined
  const res = await postWithRetry(
    `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`,
    {
      headers,
      body: JSON.stringify(payload),
      signal: req.signal,
      beforeSend: req.beforeSend,
      onResponse: providerId ? (r) => noteProviderResponse(providerId, r.headers, { model: req.model, status: r.status, generation }) : undefined,
    },
    req.onRetry,
  )
  if (!res.body) throw new ProviderError('Respuesta vacía del proveedor')

  let content = ''
  let reasoning = ''
  const details: any[] = []
  const calls = new Map<number, ToolCall>()
  let reported: Record<string, any> | undefined
  let finishReason = 'stop'
  // A reply is complete only with its end marker ([DONE]) or a finish reason: a stream that just stops is cut.
  let ended = false

  for await (const sse of readSSE(res.body, { signal: req.signal, idleMs: req.idleMs })) {
    if (sse.data === '[DONE]') {
      ended = true
      break
    }
    let chunk: any
    try {
      chunk = JSON.parse(sse.data)
    } catch {
      continue
    }
    // Some providers report failures inside an HTTP 200 stream.
    if (chunk.error) {
      const status = chunk.error?.code ?? chunk.error?.status
      // An overload or a server error after the 200 is the provider's own transient trouble: asked for again.
      if (busyInStream(chunk.error?.type ?? status, typeof status === 'number' ? status : undefined)) throw new ProviderError(errorMessage(chunk, 'Error del proveedor'), status, true, 'stream_busy')
      throw new ProviderError(errorMessage(chunk, 'Error del proveedor'), status, false)
    }
    if (chunk.usage || chunk.cost != null) {
      reported ??= {}
      const next = chunk.usage ?? {}
      mergeUsage(reported, next, ['prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens',
        'prompt_cache_hit_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'is_byok'])
      for (const [key, fields] of Object.entries({
        prompt_tokens_details: ['cached_tokens', 'cache_write_tokens', 'cache_creation_input_tokens'],
        completion_tokens_details: ['reasoning_tokens'], cost_details: ['upstream_inference_cost'],
      })) {
        if (next[key]) mergeUsage(reported[key] ??= {}, next[key], fields)
      }
      if (next.cost != null || chunk.cost != null) reported.cost = next.cost ?? chunk.cost
    }
    const choice = chunk.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? {}
    const r = delta.reasoning_content ?? delta.reasoning
    if (typeof r === 'string' && r) {
      reasoning += r
      yield { type: 'reasoning', delta: r }
    }
    // What the model says when it refuses is its reply.
    if (typeof delta.refusal === 'string' && delta.refusal) {
      content += delta.refusal
      yield { type: 'text', delta: delta.refusal }
    }
    if (Array.isArray(delta.reasoning_details)) mergeReasoningDetails(details, delta.reasoning_details)
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content
      yield { type: 'text', delta: delta.content }
    }
    for (const tc of delta.tool_calls ?? []) {
      const index = typeof tc.index === 'number' ? tc.index : calls.size
      let call = calls.get(index)
      if (!call) {
        call = { id: tc.id || id('call'), name: tc.function?.name ?? '', arguments: '' }
        calls.set(index, call)
        if (call.name) yield { type: 'tool_call', id: call.id, name: call.name }
      } else if (tc.function?.name && !call.name) {
        call.name = tc.function.name
        yield { type: 'tool_call', id: call.id, name: call.name }
      }
      if (tc.id && call.id !== tc.id && call.id.startsWith('call_')) call.id = tc.id
      if (typeof tc.function?.arguments === 'string') call.arguments += tc.function.arguments
    }
    if (choice.finish_reason) {
      finishReason = choice.finish_reason
      ended = true
    }
  }
  if (!ended) throw new ProviderError('La respuesta se cortó antes de terminar (el stream acabó sin [DONE] ni finish_reason)', undefined, true, 'stream_incomplete')

  const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c).filter((c) => c.name)
  // Cut by the provider's content filter with nothing said: its words stand in, so the reply is never blank.
  if (finishReason === 'content_filter' && !content.trim() && !toolCalls.length) {
    content = refusedReply()
    yield { type: 'text', delta: content }
  }
  const meta: Record<string, unknown> = {}
  if (details.length) meta.reasoning_details = details
  yield {
    type: 'done',
    finishReason,
    usage: usageFrom(reported),
    message: {
      role: 'assistant',
      content,
      reasoning: reasoning || undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      meta: Object.keys(meta).length ? meta : undefined,
    },
  }
}

export async function openAICompatModels(cfg: ProviderConfig, headers: Record<string, string> = {}): Promise<ModelInfo[]> {
  const h: Record<string, string> = { ...headers }
  if (cfg.apiKey) h.authorization = `Bearer ${cfg.apiKey}`
  const body = await getJson(`${cfg.baseUrl.replace(/\/$/, '')}/models`, h)
  return (body.data ?? body.models ?? []).map((m: any) => ({ id: m.id ?? m.name, label: m.name ?? m.id, context: m.context_window, ...(Array.isArray(m.input_modalities) ? { vision: m.input_modalities.includes('image') } : {}), ...(Array.isArray(m.effort?.supported_levels) ? { reasoning: true, reasoningLevels: ['off', ...m.effort.supported_levels], reasoningDefault: m.effort.default_level } : {}) }))
}

export function defineOpenAICompat(info: ProviderInfo, quirks: Quirks, models?: (cfg: ProviderConfig) => Promise<ModelInfo[]>): Provider {
  return {
    ...info,
    chat: (req, cfg) => openAICompatChat(req, cfg, quirks, info.id),
    models: models ?? ((cfg) => openAICompatModels(cfg, quirks.headers?.(cfg))),
  }
}
