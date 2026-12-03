import { connectFailed, errorMessage, getJson, readSSE } from './http.ts'
import { friendly } from './chatgpt-oauth.ts'
import { noteProviderResponse, noteProviderUsageError } from '../services/model-usage-state.ts'
import { busyInStream, measuredCacheRead, ProviderError, refusedReply, type ChatMessage, type ChatRequest, type ModelInfo, type Provider, type ProviderConfig, type StreamEvent, type ToolCall, type Usage } from './types.ts'
import { sleep } from '../util.ts'
import { resolveEffort, supportedEfforts } from '../../../shared/model-policy.ts'

/*
 * ChatGPT through the person's plan: the Responses API at api.openai.com/v1 with the access token from
 * «Iniciar sesión con ChatGPT» (chatgpt-oauth.ts). The program's rules (developers.openai.com/siwc/
 * token-sharing-open-source/preview-limitations) shape the request:
 *   - every request is `store: false, stream: true`, and the whole history goes in `input` each time;
 *   - the system prompt goes in `instructions` (system items are rejected);
 *   - no temperature, max_output_tokens, metadata, previous_response_id, prompt_cache_retention, user…;
 *   - function tools must be grouped in a namespace;
 *   - success is only `response.completed`; plan limits arrive as `response.failed` with a code.
 * Reasoning comes back encrypted (`include: reasoning.encrypted_content`) and travels in message meta, so a
 * tool loop keeps its chain of thought without storing anything at OpenAI.
 */

const NAMESPACE = 'faro'
const RETRIES = 3

/** Plan errors, in the person's words. Codes from …/token-sharing-open-source/errors-and-recovery. */
const PLAN_ERRORS: Record<string, { text: string; retry?: boolean }> = {
  subscription_sharing_usage_limit_exceeded: { text: 'Llegaste al límite de uso de tu plan de ChatGPT por ahora. Puedes ver tu uso en ChatGPT › Configuración › Uso, o elegir otro modelo para seguir.' },
  subscription_sharing_usage_unavailable: { text: 'El uso de tu plan de ChatGPT no está disponible ahora mismo. Inténtalo de nuevo en un momento.', retry: true },
  subscription_sharing_user_unavailable: { text: 'ChatGPT no está disponible ahora mismo. Inténtalo de nuevo en un momento.', retry: true },
  subscription_sharing_user_not_eligible: { text: 'Tu cuenta o tu espacio de trabajo de ChatGPT no permite usar el plan desde otras apps. Elige otro modelo en Ajustes › Modelo de IA.' },
  subscription_sharing_unsupported_capability: { text: 'ChatGPT no admite algo de lo que Faro le pidió con este modelo. Prueba con otro modelo de ChatGPT.' },
  subscription_sharing_route_not_supported: { text: 'ChatGPT rechazó la forma en que Faro le habla. Actualiza Faro.' },
  subscription_sharing_invalid_user: { text: 'ChatGPT no aceptó tu sesión. Si sigue pasando, vuelve a iniciar sesión en Ajustes › Modelo de IA.' },
  chatpass_v2_scope_not_authorized: { text: 'Faro no tiene permiso para usar tu plan de ChatGPT. Vuelve a iniciar sesión y acepta el uso del plan.' },
  chatpass_v2_invalid_authorization_context: { text: 'Faro no tiene permiso para usar tu plan de ChatGPT. Vuelve a iniciar sesión y acepta el uso del plan.' },
}

/** A 429 that says the money or quota is gone, not that the requests came too fast: waiting does not change it. */
const NO_CREDIT = /insufficient_quota|billing_hard_limit|credit_balance|exceeded your current quota/i

/**
 * Turns an HTTP error body or a failed stream event into a ProviderError the person can read. With an API key
 * (`withKey`) there is no plan or session to talk about: the error carries no text of its own, and the agent loop
 * words it with the provider's name («OpenAI no aceptó la clave», «no tiene saldo»).
 */
export function chatgptError(status: number | undefined, body: any, withKey = false): ProviderError & { friendly?: string; code?: string } {
  const err = body?.error ?? body?.response?.error ?? body
  const code: string | undefined = typeof err?.code === 'string' ? err.code : undefined
  const known = code && !withKey ? PLAN_ERRORS[code] : undefined
  const technical = `${code ?? `HTTP ${status ?? '?'}`}: ${errorMessage(body, 'error')}`.slice(0, 300)
  let text = known?.text
  let retry = !!known?.retry
  if (!text) {
    // Admission errors (before a stream opens) may come as {"detail": "..."}: diagnostic, not a code.
    if (status === 401) text = 'ChatGPT no aceptó tu sesión o el permiso de uso del plan. Vuelve a iniciar sesión en Ajustes › Modelo de IA.'
    else if (status === 403) text = 'ChatGPT no permite este uso desde tu cuenta o tu región.'
    else if (status === 429) {
      text = 'ChatGPT recibe demasiadas peticiones ahora mismo. Inténtalo de nuevo en un momento.'
      retry = true
    } else if (status && status >= 500) {
      text = 'ChatGPT no está disponible ahora mismo. Inténtalo de nuevo en un momento.'
      retry = true
    } else text = `ChatGPT no pudo responder: ${errorMessage(body, `error ${status ?? ''}`).slice(0, 200)}`
  }
  if (status === 429 && NO_CREDIT.test(`${code ?? ''} ${typeof err?.type === 'string' ? err.type : ''} ${errorMessage(body, '')}`)) retry = false
  const e = new ProviderError(technical, status, retry) as ProviderError & { friendly?: string; code?: string }
  if (!withKey) friendly(e, text)
  e.code = code
  return e
}

/**
 * A failure ChatGPT reports inside the stream that is its own passing trouble (server_is_overloaded, server_error, a
 * 5xx): a reply that broke, as with the other providers (types.ts 'stream_busy'), so the turn asks again by itself and,
 * if it never recovers, she reads it in her language instead of «ChatGPT no pudo responder: Our servers are…». The
 * plan's own codes keep their words.
 */
function midStream(e: ReturnType<typeof chatgptError>): ReturnType<typeof chatgptError> {
  if ((e.code && PLAN_ERRORS[e.code]) || !busyInStream(e.code, e.status)) return e
  e.code = 'stream_busy'
  e.retryable = true
  delete e.friendly
  return e
}

function userContent(m: ChatMessage): any[] {
  const parts: any[] = [{ type: 'input_text', text: m.content || ' ' }]
  for (const img of m.images ?? []) parts.push({ type: 'input_image', image_url: `data:${img.mime};base64,${img.data}` })
  return parts
}

/** Faro's provider-neutral history as Responses input items. */
export function toInput(messages: ChatMessage[]): any[] {
  const out: any[] = []
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: userContent(m) })
    else if (m.role === 'assistant') {
      const reasoning = m.meta?.openai_reasoning
      if (Array.isArray(reasoning)) out.push(...reasoning)
      if (m.content) out.push({ role: 'assistant', content: m.content })
      const raw = (m.meta?.openai_calls ?? {}) as Record<string, { name?: string; namespace?: string }>
      for (const c of m.toolCalls ?? []) {
        const original = raw[c.id]
        const item: Record<string, unknown> = { type: 'function_call', call_id: c.id, name: original?.name ?? c.name, arguments: c.arguments || '{}' }
        if (original?.namespace) item.namespace = original.namespace
        out.push(item)
      }
    } else out.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content || ' ' })
  }
  return out
}

/** The tool name Faro knows, whether the model answers `read_file` + namespace or `faro.read_file`. */
function localName(name: string): string {
  for (const sep of ['.', '__', '/', ':']) if (name.startsWith(`${NAMESPACE}${sep}`)) return name.slice(NAMESPACE.length + sep.length)
  return name
}

export function buildBody(req: ChatRequest): Record<string, unknown> {
  const input = toInput(req.messages)
  // JSON mode validates input as well as instructions. Keep this provider-only format directive out of
  // persisted human messages; developer items are supported on the ChatGPT plan route.
  if (req.json) input.unshift({ role: 'developer', content: 'Return the final response as a valid JSON object.' })
  const body: Record<string, unknown> = {
    model: req.model,
    instructions: req.system,
    input,
    store: false,
    prompt_cache_key: req.cacheKey,
    stream: true,
    include: ['reasoning.encrypted_content'],
  }
  if (req.tools.length) {
    body.tools = [
      {
        type: 'namespace',
        name: NAMESPACE,
        description: 'Las herramientas de Faro en la Mac de la persona.',
        // Responses may normalize an omitted `strict` into strict mode. Faro's shared schemas use true
        // omission (vault_edit({}), optional follow-ups), not required nullable placeholders.
        tools: req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })),
      },
    ]
    // 'none' closes a turn with the namespace still declared: the cached prefix is kept (types.ts toolChoice).
    body.tool_choice = req.toolChoice ?? 'auto'
  }
  if (supportedEfforts('openai', req.model).length) {
    const effort = resolveEffort('openai', req.model, req.reasoning)
    body.reasoning = { effort: effort === 'off' ? 'none' : effort, summary: 'auto' }
  }
  if (req.json) body.text = { format: { type: 'json_object' } }
  return body
}

async function send(req: ChatRequest, cfg: ProviderConfig): Promise<Response> {
  const url = `${cfg.baseUrl.replace(/\/$/, '')}/responses`
  // The token only ever goes to OpenAI's API.
  if (!/^https:\/\/([a-z0-9-]+\.)*openai\.com(\/|$)/i.test(url)) throw new ProviderError('La sesión de ChatGPT solo se envía a api.openai.com', 400)
  const body = buildBody(req)
  // API keys support an output cap; ChatGPT plan tokens explicitly forbid this field.
  if (cfg.extra.faroApiKey === true && req.maxTokens) body.max_output_tokens = req.maxTokens
  const init = {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.apiKey ?? ''}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal: req.signal,
  }
  let last: ProviderError | undefined
  let reached = false
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    let res: Response | undefined
    req.beforeSend?.()
    try {
      const attemptSignal = req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000)
      res = await fetch(url, { ...init, redirect: 'error', signal: attemptSignal })
    } catch (e: any) {
      if (req.signal?.aborted) throw e
      // Never reached the provider (no network, no DNS): nothing can have been billed (services/budget.ts keeps only what may have been).
      if (!connectFailed(e)) reached = true
      const err = new ProviderError(e?.message ?? 'fetch failed', undefined, true)
      last = cfg.extra.faroApiKey === true ? err : friendly(err, 'No hay conexión con ChatGPT. Revisa tu internet e inténtalo de nuevo.')
    }
    if (res) {
      const providerId = cfg.extra.faroApiKey === true ? 'openai' : 'chatgpt'
      try {
        noteProviderResponse(providerId, res.headers, { model: req.model, status: res.status })
      } catch {}
    }
    if (res?.ok) return res
    if (res) {
      const text = await res.text().catch(() => '')
      let parsed: unknown = text
      try {
        parsed = JSON.parse(text)
      } catch {}
      last = Object.assign(chatgptError(res.status, parsed, cfg.extra.faroApiKey === true), { possiblyBilled: reached })
      const providerId = cfg.extra.faroApiKey === true ? 'openai' : 'chatgpt'
      try {
        noteProviderUsageError(providerId, { status: res.status, code: last.code, message: last.message, headers: res.headers })
      } catch {}
      if (!last.retryable) throw last
    }
    if (attempt === RETRIES) break
    const ra = res?.headers.get('retry-after')
    const raSec = ra ? Number(ra) : NaN
    const raMs = Number.isFinite(raSec) && raSec > 0 ? Math.min(30_000, raSec * 1000) : ra ? Math.min(30_000, Math.max(0, Date.parse(ra) - Date.now())) : NaN
    const waitMs = Number.isFinite(raMs) && raMs > 0 ? raMs : Math.min(15_000, 1000 * 2 ** attempt) + Math.random() * 300
    req.onRetry?.({ type: 'retry', attempt: attempt + 1, waitMs, reason: (last as any)?.friendly ?? last?.message ?? 'error' })
    await sleep(waitMs, req.signal)
  }
  if (last && last.status === undefined && !reached && !last.code) last.code = 'no_connection'
  throw last ?? new ProviderError('ChatGPT no respondió', undefined, true)
}

function usageFrom(u: any): Usage {
  return {
    input: Number(u?.input_tokens ?? 0),
    cachedInput: Number(u?.input_tokens_details?.cached_tokens ?? 0),
    cacheReadReported: measuredCacheRead(u?.input_tokens_details?.cached_tokens, u?.input_tokens),
    ...(typeof u?.input_tokens_details?.cache_write_tokens === 'number' ? { cacheWrite: u.input_tokens_details.cache_write_tokens } : {}),
    output: Number(u?.output_tokens ?? 0),
    reasoningTokens: u?.output_tokens_details?.reasoning_tokens ?? undefined,
  }
}

async function* chat(req: ChatRequest, cfg: ProviderConfig): AsyncGenerator<StreamEvent> {
  const res = await send(req, cfg)
  if (!res.body) throw new ProviderError('Respuesta vacía de ChatGPT')
  let text = ''
  let reasoning = ''
  const done: any[] = []
  const announced = new Set<string>()
  let final: any
  let finishReason = 'stop'
  let ended = false
  for await (const sse of readSSE(res.body, { signal: req.signal, idleMs: req.idleMs })) {
    let ev: any
    try {
      ev = JSON.parse(sse.data)
    } catch {
      continue
    }
    switch (ev.type ?? sse.event) {
      case 'response.output_text.delta':
        if (typeof ev.delta === 'string' && ev.delta) {
          text += ev.delta
          yield { type: 'text', delta: ev.delta }
        }
        break
      // What the model says when it refuses is its reply.
      case 'response.refusal.delta':
        if (typeof ev.delta === 'string' && ev.delta) {
          text += ev.delta
          yield { type: 'text', delta: ev.delta }
        }
        break
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (typeof ev.delta === 'string' && ev.delta) {
          reasoning += ev.delta
          yield { type: 'reasoning', delta: ev.delta }
        }
        break
      case 'response.output_item.added':
        if (ev.item?.type === 'function_call' && ev.item.call_id && !announced.has(ev.item.call_id)) {
          announced.add(ev.item.call_id)
          yield { type: 'tool_call', id: ev.item.call_id, name: localName(String(ev.item.name ?? '')) }
        }
        break
      case 'response.output_item.done':
        if (ev.item) done[typeof ev.output_index === 'number' ? ev.output_index : done.length] = ev.item
        break
      case 'response.completed':
        final = ev.response
        ended = true
        break
      case 'response.incomplete':
        final = ev.response
        finishReason = final?.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'incomplete'
        ended = true
        break
      case 'response.failed':
        throw midStream(chatgptError(undefined, ev.response?.error ? { error: ev.response.error } : ev, cfg.extra.faroApiKey === true))
      case 'error':
        throw midStream(chatgptError(typeof ev.status === 'number' ? ev.status : undefined, ev.error ? ev : { error: ev }, cfg.extra.faroApiKey === true))
    }
  }
  // Only response.completed (or incomplete, handled apart) means the answer finished.
  if (!ended) {
    const cut = new ProviderError('El stream de ChatGPT terminó sin response.completed', undefined, true, 'stream_incomplete')
    throw cfg.extra.faroApiKey === true ? cut : friendly(cut, 'La respuesta de ChatGPT se cortó antes de terminar. Inténtalo de nuevo.')
  }

  const output: any[] = Array.isArray(final?.output) && final.output.length ? final.output : done.filter(Boolean)
  const toolCalls: ToolCall[] = []
  const calls: Record<string, { name?: string; namespace?: string }> = {}
  const reasoningItems: any[] = []
  let messageText = ''
  for (const item of output) {
    if (item?.type === 'reasoning') {
      const keep: Record<string, unknown> = { type: 'reasoning', summary: Array.isArray(item.summary) ? item.summary : [] }
      if (item.id) keep.id = item.id
      if (item.encrypted_content) keep.encrypted_content = item.encrypted_content
      reasoningItems.push(keep)
    } else if (item?.type === 'function_call') {
      const id = String(item.call_id ?? item.id ?? '')
      if (!id) continue
      toolCalls.push({ id, name: localName(String(item.name ?? '')), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) })
      calls[id] = { name: item.name, ...(item.namespace ? { namespace: item.namespace } : {}) }
    } else if (item?.type === 'message') {
      for (const part of item.content ?? []) {
        if (part?.type === 'output_text' && typeof part.text === 'string') messageText += part.text
        else if (part?.type === 'refusal' && typeof part.refusal === 'string') messageText += part.refusal
      }
    }
  }
  let content = text || messageText
  // Cut by the content filter with nothing said: its words stand in, so the reply is never blank.
  if (final?.incomplete_details?.reason === 'content_filter' && !content.trim() && !toolCalls.length) {
    content = refusedReply()
    yield { type: 'text', delta: content }
  }
  const meta: Record<string, unknown> = {}
  if (reasoningItems.length) meta.openai_reasoning = reasoningItems
  if (toolCalls.length) meta.openai_calls = calls
  yield {
    type: 'done',
    finishReason: toolCalls.length ? 'tool_calls' : finishReason,
    usage: usageFrom(final?.usage),
    message: {
      role: 'assistant',
      content,
      reasoning: reasoning || undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      meta: Object.keys(meta).length ? meta : undefined,
    },
  }
}

/** The models this account may use: GET /v1/models → { models: [{ slug, display_name, visibility }] }. */
async function models(cfg: ProviderConfig): Promise<ModelInfo[]> {
  const body = await getJson(`${cfg.baseUrl.replace(/\/$/, '')}/models`, { authorization: `Bearer ${cfg.apiKey ?? ''}` })
  if (Array.isArray(body?.models)) {
    return body.models
      .filter((m: any) => typeof m?.slug === 'string' && (m.visibility === undefined || m.visibility === 'list'))
      .map((m: any) => ({ id: m.slug, label: m.display_name ?? m.slug, tools: true, reasoning: true, vision: true }))
  }
  return (body?.data ?? []).filter((m: any) => typeof m?.id === 'string').map((m: any) => ({ id: m.id, label: m.id, tools: true, reasoning: true, vision: true }))
}

export const chatgpt: Provider = {
  id: 'chatgpt',
  label: 'ChatGPT',
  auth: 'oauth',
  defaultBaseUrl: 'https://api.openai.com/v1',
  description: 'Tu plan de ChatGPT, iniciando sesión con tu cuenta. Sin llaves ni pago por uso: cuenta en los límites de tu plan.',
  cacheStrategy: 'Cada petición lleva el historial completo (store: false) con el razonamiento cifrado de vuelta; Faro mantiene el prefijo estable.',
  chat,
  models,
}
