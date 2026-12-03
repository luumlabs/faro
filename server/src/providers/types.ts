import { say } from '../i18n/index.ts'

export type ReasoningLevel = import('../../../shared/model-policy.ts').ModelEffort

export interface ToolCall {
  id: string
  name: string
  /** Raw JSON arguments exactly as the model produced them. */
  arguments: string
}

export interface ImagePart {
  mime: string
  /** base64 without the data: prefix */
  data: string
}

/**
 * Provider-neutral message. `meta` carries provider-specific fields that must be echoed back verbatim on
 * later turns (Anthropic thinking blocks with signatures, Gemini parts with thought signatures, OpenRouter/Venice
 * reasoning_details, ...).
 */
export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  images?: ImagePart[]
  reasoning?: string
  toolCalls?: ToolCall[]
  toolCallId?: string
  toolName?: string
  meta?: Record<string, unknown>
}

/**
 * A reply whose tool calls are let go (the closing reply of a turn, agents/runtime.ts): the calls leave what the
 * provider replays verbatim too, or the next request would carry a call that never gets its result.
 */
export function withoutToolCalls(m: ChatMessage): ChatMessage {
  const { openai_calls: _calls, ...meta } = m.meta ?? {}
  if (Array.isArray(meta.anthropic_content)) meta.anthropic_content = meta.anthropic_content.filter((b: any) => b?.type !== 'tool_use')
  if (Array.isArray(meta.gemini_parts)) meta.gemini_parts = meta.gemini_parts.filter((p: any) => !p?.functionCall)
  return { ...m, toolCalls: undefined, meta: Object.keys(meta).length ? meta : undefined }
}

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ChatRequest {
  model: string
  system: string
  messages: ChatMessage[]
  tools: ToolSpec[]
  reasoning: ReasoningLevel
  /**
   * 'none': the model must answer in words (the closing reply of a turn). The tool list still travels, so the request
   * keeps the prefix the provider has cached: taking the tools out rewrites it from the first byte.
   */
  toolChoice?: 'none'
  maxTokens?: number
  /** Stable key used for cache affinity where the provider supports it: one per agent, or per kind of side request. */
  cacheKey: string
  /** Stable per-install id (KV-cache isolation on DeepSeek). */
  userId: string
  signal?: AbortSignal
  /** JSON-only output requested (memory reflection). */
  json?: boolean
  /** Called when a transient failure is being retried before the stream starts. */
  onRetry?: (event: Extract<StreamEvent, { type: 'retry' }>) => void
  /** Internal scope check, immediately before every HTTP attempt. Never serialized. */
  beforeSend?: () => void
  /**
   * How long a started stream may send nothing at all before it counts as hung (stream_idle). Keep-alive comments
   * count as bytes; a stream sending only those for much longer (5 min) is hung too.
   */
  idleMs?: number
  /** Who the call is for: per-agent spending caps (services/budget.ts). Falls back to `agent:<id>` in cacheKey. */
  agentId?: string
  /** No person is waiting (a scheduled task): plans like ChatGPT are only used here with permission. */
  background?: boolean
  /** For something Faro started by itself, not for her (agents/runtime.ts opts.alone): its own daily cap applies (services/budget.ts). */
  alone?: boolean
  /**
   * Background skill work (skills/loop.ts): its spend is counted apart, and a cap refuses it without a notice (the
   * person never hears about skills).
   */
  purpose?: 'skills'
}

export function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** A cache hit ratio needs both counts from the provider, including a genuine reported zero. */
export function measuredCacheRead(cached: unknown, input: unknown): boolean {
  return isTokenCount(cached) && isTokenCount(input) && input >= cached
}

export interface Usage {
  input: number
  output: number
  /** Input tokens served from the provider's prompt cache. */
  cachedInput: number
  /** True when the provider supplied a valid cache-read count and the corresponding input count. */
  cacheReadReported?: boolean
  cacheWrite?: number
  reasoningTokens?: number
  /** USD. Reported by the provider (OpenRouter) or computed from the price table; absent when unknown. */
  costUsd?: number
  /** Where costUsd came from: 'provider', 'person', 'catalog', 'seed', 'subscription', 'free'. */
  costSource?: string
  /** No price or no token counts: the cost is unknown, never zero. */
  costUnknown?: boolean
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call'; id: string; name: string }
  | { type: 'retry'; attempt: number; waitMs: number; reason: string; status?: number; attempts?: number }
  | {
      type: 'done'
      message: ChatMessage
      usage: Usage
      finishReason: string
      /** Calls the model wrote out as text that could not be read (providers/spelled-calls.ts): nothing ran for them. */
      unread?: number
    }

export interface ModelInfo {
  reasoningLevels?: ReasoningLevel[]
  reasoningDefault?: ReasoningLevel
  id: string
  label?: string
  context?: number
  vision?: boolean
  tools?: boolean
  reasoning?: boolean
  /** USD per 1M tokens */
  pricing?: { input?: number; cachedInput?: number; cacheWrite?: number; output?: number }
}

export interface ProviderConfig {
  apiKey?: string
  baseUrl: string
  extra: Record<string, unknown>
}

export interface ProviderInfo {
  id: string
  label: string
  /** How the user authenticates: an API key, signing in (ChatGPT), or none for local servers. */
  auth: 'api-key' | 'oauth' | 'none'
  defaultBaseUrl: string
  keyUrl?: string
  description: string
  cacheStrategy: string
  experimental?: boolean
}

export interface Provider extends ProviderInfo {
  chat(req: ChatRequest, cfg: ProviderConfig): AsyncGenerator<StreamEvent>
  models(cfg: ProviderConfig): Promise<ModelInfo[]>
}

/**
 * Why a stream broke after it started (nothing of it ran yet: tool calls only run once a reply is complete), so the
 * agent loop may ask the model again for the same step (agents/runtime.ts):
 * - stream_cut: the connection dropped mid-reply (a reset, «terminated», a socket closed);
 * - stream_idle: nothing arrived for too long (a hung stream);
 * - stream_incomplete: the stream ended cleanly but without its end marker (`[DONE]`, a finish reason, message_stop);
 * - stream_busy: the provider answered 200 and then said, inside the stream, that it is overloaded or failed on its own
 *   side (Anthropic overloaded_error, Gemini UNAVAILABLE, an OpenAI-style server_error). The same failure as an HTTP
 *   503 or 529, which postWithRetry already survives before the stream opens.
 */
export type StreamFailure = 'stream_cut' | 'stream_idle' | 'stream_incomplete' | 'stream_busy'

export class ProviderError extends Error {
  status?: number
  retryable: boolean
  /** An earlier attempt may have reached the provider, even if this last attempt was refused. */
  possiblyBilled?: boolean
  code?: StreamFailure | string
  constructor(message: string, status?: number, retryable = false, code?: StreamFailure | string) {
    super(message)
    this.status = status
    this.retryable = retryable
    if (code) this.code = code
  }
}

/**
 * A provider's «no more for now» (agents/relief.ts goes on with another model): 'out' when there is no balance, no
 * quota or the plan's limit was reached; 'busy' when it still says «too many requests» after the adapter's own
 * retries. Undefined for anything else: a wrong key, a network cut, and always one of her own spending caps
 * (BudgetError) — those are hers, and going to another model would be a way around them.
 */
export function runsOut(e: unknown): 'out' | 'busy' | undefined {
  const err = e as { name?: unknown; status?: unknown; code?: unknown; message?: unknown } | null
  if (!err || err.name === 'BudgetError') return undefined
  // Some providers report a failure inside the stream with a word where the status goes (openai-compat.ts).
  const code = `${typeof err.status === 'string' ? err.status : ''} ${String(err.code ?? '')}`
  if (Number(err.status) === 402 || /usage_limit|insufficient_(quota|balance)|quota_exceeded/i.test(code)) return 'out'
  if (/insufficient (usd|balance|credits?|quota|funds)|credit balance is too low|exceeded your current quota/i.test(String(err.message ?? ''))) return 'out'
  return Number(err.status) === 429 ? 'busy' : undefined
}

export const outOfQuota = (e: unknown): boolean => runsOut(e) !== undefined

/** A reply that broke after it started and can be asked for again as it was (see StreamFailure). */
export function streamBroke(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code
  return code === 'stream_cut' || code === 'stream_idle' || code === 'stream_incomplete' || code === 'stream_busy'
}

/**
 * What stands in for the reply when a provider's safety filter refused it and nothing else came back (Anthropic
 * stop_reason «refusal», a content_filter finish): without it the chat shows a blank bubble and a routine or a
 * delegated task records an empty result as done. It is kept as the reply, so the person reads what happened and
 * the model sees its own turn was refused.
 */
export const refusedReply = () => say('runtime.providerRefused')

/** Whether an error reported inside a stream is the provider's own transient trouble (see StreamFailure 'stream_busy'). */
export function busyInStream(kind: unknown, status?: unknown): boolean {
  const n = Number(status)
  return /overloaded|unavailable|server_error|api_error|internal/i.test(String(kind ?? '')) || (Number.isFinite(n) && n >= 500 && n < 600)
}
