import { anthropicChat } from './anthropic.ts'
import { getJson } from './http.ts'
import { openAICompatChat, type Quirks } from './openai-compat.ts'
import type { ChatRequest, ModelInfo, Provider, ProviderConfig, StreamEvent } from './types.ts'
import { supportedEfforts } from '../../../shared/model-policy.ts'

/*
 * Command Code Provider API (https://commandcode.ai/docs/provider-api).
 *
 * Official third-party access uses a Command Code API key generated in Studio (https://commandcode.ai/settings/keys)
 * and sent as `Authorization: Bearer <key>` against `https://api.commandcode.ai/provider/v1`.
 *
 * Command Code exposes both OpenAI-compatible (`/chat/completions`, `/responses`) and Anthropic-compatible
 * (`/messages`) routes on the same base URL, and documents a strict per-model routing rule:
 *  - Claude models (`claude-*`) are served ONLY on `/messages` (sending them to `/chat/completions` returns HTTP 400);
 *  - OpenAI, Gemini, DeepSeek, Kimi, Qwen, GLM, MiniMax, xAI, Meta, Mistral, etc. are served on `/chat/completions`;
 *  - Decision models (`typesafe/jev*`) are served only on `/systemone` (non-chat) and are excluded from chat discovery.
 *
 * `GET /provider/v1/models` publishes `supported_endpoints` for every model. This adapter caches those routes per
 * base URL and falls back to `/^claude-/i` when a conversation starts before the first model list refresh.
 */

export type CommandCodeProtocol = 'chat_completions' | 'messages'

const ENDPOINT_CACHE_MS = 3_600_000
const endpointCache = new Map<string, { at: number; routes: Map<string, string[]> }>()

/** Clear cached per-model endpoint metadata (used by tests). */
export function clearCommandCodeCache(): void {
  endpointCache.clear()
}

const normalizeBase = (baseUrl: string) => baseUrl.replace(/\/$/, '')

/** Decide whether a Command Code model should be called via Anthropic `/messages` or OpenAI `/chat/completions`. */
export function commandCodeProtocol(model: string, endpoints?: readonly string[]): CommandCodeProtocol {
  if (Array.isArray(endpoints) && endpoints.length > 0) {
    if (endpoints.includes('/messages') && !endpoints.includes('/chat/completions')) return 'messages'
    if (endpoints.includes('/chat/completions')) return 'chat_completions'
    if (endpoints.includes('/messages')) return 'messages'
  }
  return /^claude-/i.test(model) ? 'messages' : 'chat_completions'
}

/** Whether a model entry from `/provider/v1/models` supports conversational chat (excludes `/systemone`-only models). */
function supportsChat(endpoints: unknown): boolean {
  if (!Array.isArray(endpoints) || endpoints.length === 0) return true
  return endpoints.includes('/chat/completions') || endpoints.includes('/messages')
}

function inferVision(id: string): boolean {
  return /^(claude-|gpt-[456]|google\/gemini-|xai\/grok-4)|vision|-vl\b|omni/i.test(id)
}

function inferReasoning(id: string): boolean {
  return /^(claude-|gpt-[56]|o[134](?:-|$)|google\/gemini-(?:2\.5|3|4)|deepseek\/deepseek-(?:v4|r1)|moonshotai\/kimi-k[23]|qwen\/qwen3|xai\/grok-4|zai\/glm-5|minimax\/minimax-m[23])/i.test(id)
}

async function fetchModels(cfg: ProviderConfig): Promise<ModelInfo[]> {
  const base = normalizeBase(cfg.baseUrl)
  const headers: Record<string, string> = {}
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
  const body = await getJson(`${base}/models`, headers)
  const raw: any[] = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  const routes = new Map<string, string[]>()
  const out: ModelInfo[] = []
  for (const m of raw) {
    const id = typeof m?.id === 'string' ? m.id : typeof m?.name === 'string' ? m.name : ''
    if (!id) continue
    const endpoints: string[] | undefined = Array.isArray(m.supported_endpoints)
      ? m.supported_endpoints.filter((e: unknown): e is string => typeof e === 'string')
      : undefined
    if (endpoints) routes.set(id, endpoints)
    if (!supportsChat(endpoints)) continue
    out.push({
      id,
      label: typeof m.name === 'string' && m.name ? m.name : id,
      context: typeof m.context_length === 'number' ? m.context_length : typeof m.context_window === 'number' ? m.context_window : undefined,
      vision: Array.isArray(m.input_modalities) ? m.input_modalities.includes('image') : inferVision(id),
      tools: true,
      reasoning: inferReasoning(id),
    })
  }
  endpointCache.set(base, { at: Date.now(), routes })
  return out
}

async function routesFor(cfg: ProviderConfig, model: string): Promise<string[] | undefined> {
  const base = normalizeBase(cfg.baseUrl)
  const hit = endpointCache.get(base)
  if (hit && Date.now() - hit.at < ENDPOINT_CACHE_MS) return hit.routes.get(model)
  // Avoid extra network latency on the obvious Claude or slash-prefixed models when cold, while still populating
  // routes whenever `models()` is called (or if an unprefixed non-Claude id needs discovery).
  if (/^claude-/i.test(model)) return ['/messages']
  return hit?.routes.get(model)
}

const openAIQuirks: Quirks = {
  body(req) {
    const body: Record<string, unknown> = { prompt_cache_key: req.cacheKey }
    const efforts = supportedEfforts('commandcode', req.model)
    if (efforts.length) {
      if (req.reasoning !== 'off') body.reasoning_effort = req.reasoning
      else if (/^gpt-5(?:\.[1-9])?/i.test(req.model)) body.reasoning_effort = 'none'
    }
    return body
  },
  assistant(m) {
    const extra: Record<string, unknown> = {}
    if (m.meta?.reasoning_details) extra.reasoning_details = m.meta.reasoning_details
    if (m.reasoning) extra.reasoning_content = m.reasoning
    return extra
  },
}

async function* chat(req: ChatRequest, cfg: ProviderConfig): AsyncGenerator<StreamEvent> {
  const routes = await routesFor(cfg, req.model)
  if (commandCodeProtocol(req.model, routes) === 'messages') {
    const base = normalizeBase(cfg.baseUrl)
    yield* anthropicChat(req, cfg, {
      endpoint: `${base}/messages`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey ?? ''}`,
        'anthropic-version': '2023-06-01',
      },
      providerId: 'commandcode',
    })
    return
  }
  yield* openAICompatChat(req, cfg, openAIQuirks, 'commandcode')
}

export const commandcode: Provider = {
  id: 'commandcode',
  label: 'Command Code',
  auth: 'api-key',
  defaultBaseUrl: 'https://api.commandcode.ai/provider/v1',
  keyUrl: 'https://commandcode.ai/settings/keys',
  description: 'API oficial de Command Code: Claude, GPT, Gemini y modelos abiertos con tus créditos o plan.',
  cacheStrategy: 'Caché por modelo: breakpoints cache_control en Claude (/messages) y prefijo estable con prompt_cache_key en /chat/completions.',
  chat,
  models: fetchModels,
}
