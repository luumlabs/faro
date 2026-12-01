/** One policy for pickers and requests. Unknown models retain their provider defaults. */
export const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ModelEffort = typeof REASONING_LEVELS[number]
export interface ModelPolicyInfo {
  reasoning?: boolean
  reasoningLevels?: ModelEffort[]
  reasoningDefault?: ModelEffort
}
export function supportedEfforts(provider: string, model: string, info?: ModelPolicyInfo): ModelEffort[] {
  if (info?.reasoningLevels) return [...new Set(info.reasoningLevels.filter(v => REASONING_LEVELS.includes(v)))]
  if (info?.reasoning === false) return []
  const id = model.toLowerCase()
  if (provider === 'deepseek') return /deepseek-(flash|v4)/.test(id) ? ['off', 'low', 'high', 'max'] : /reasoner/.test(id) ? ['high'] : []
  if (provider === 'openai' || provider === 'chatgpt') {
    if (/^gpt-6(?:[.-]|$)/.test(id)) return ['low', 'medium', 'high', 'xhigh', 'max']
    if (/^gpt-5\.[6-9]/.test(id)) return ['off', 'low', 'medium', 'high', 'xhigh', 'max']
    if (/^gpt-5\.[2-5]/.test(id)) return /pro/.test(id) ? ['medium', 'high', 'xhigh'] : ['off', 'low', 'medium', 'high', 'xhigh']
    if (/^gpt-5\.1/.test(id)) return /codex/.test(id) ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high']
    if (/^gpt-5(?:-|$)/.test(id)) return /pro/.test(id) ? ['high'] : ['minimal', 'low', 'medium', 'high']
    if (/^o[134](?:-|$)/.test(id)) return /pro/.test(id) ? ['high'] : ['low', 'medium', 'high']
    return []
  }
  if (provider === 'anthropic') {
    if (/claude-(opus|sonnet|haiku|fable|mythos)-5|claude-(opus|sonnet)-4-[6-9]/.test(id)) return /opus|fable|mythos/.test(id) ? ['low', 'medium', 'high', 'max'] : ['low', 'medium', 'high']
    return /claude-(3-7|sonnet-4|opus-4|haiku-4)/.test(id) ? ['off', 'low', 'high', 'max'] : []
  }
  if (provider === 'google') {
    // Gemini 4 and 3.8 Flash always think (low, medium, high); the other 3.x can go down to «minimal», shown as off.
    if (/^gemini-(4|3\.8-flash)/.test(id)) return ['low', 'medium', 'high']
    if (/^gemini-3/.test(id)) return ['off', 'low', 'medium', 'high']
    if (/^gemini-2\.5/.test(id)) return /pro/.test(id) ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high']
    return []
  }
  if (provider === 'groq') {
    if (/gpt-oss/.test(id)) return ['low', 'medium', 'high']
    if (/qwen3[.-]8/.test(id)) return ['off', 'low', 'medium', 'high']
    if (/qwen3[.-]6/.test(id)) return ['off', 'high']
    return []
  }
  if (provider === 'xai') {
    if (/grok-4\.[6-9]/.test(id)) return ['low', 'medium', 'high', 'xhigh']
    if (/grok-4\.5/.test(id)) return ['low', 'medium', 'high']
    if (/grok-4\.3/.test(id)) return ['off', 'low', 'medium', 'high']
    if (/grok-3-mini/.test(id)) return ['low', 'high']
    return []
  }
  if (provider === 'openrouter' && info?.reasoning) return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
  if (provider === 'commandcode') {
    if (/^claude-/.test(id)) return supportedEfforts('anthropic', id)
    if (/^(gpt-|o[134](?:-|$))/.test(id)) return supportedEfforts('openai', id)
    if (/^deepseek\//.test(id)) return supportedEfforts('deepseek', id.slice('deepseek/'.length))
    if (/^google\//.test(id)) return supportedEfforts('google', id.slice('google/'.length))
    if (/^xai\//.test(id)) return supportedEfforts('xai', id.slice('xai/'.length))
    return []
  }
  // Venice reports exact effort options live. Local and custom gateways are never guessed.
  return []
}
export function resolveEffort(provider: string, model: string, wanted: ModelEffort | 'auto', info?: ModelPolicyInfo, background = false): ModelEffort {
  const levels = supportedEfforts(provider, model, info)
  if (!levels.length) return 'off'
  if (background && levels.includes('low')) return 'low'
  const defaultLevel = info?.reasoningDefault && levels.includes(info.reasoningDefault) ? info.reasoningDefault : levels.includes('medium') ? 'medium' : levels.includes('high') ? 'high' : levels[0]!
  if (wanted === 'auto') return background && levels.includes('low') ? 'low' : defaultLevel
  if (levels.includes(wanted)) return wanted
  if (wanted === 'off' || wanted === 'minimal') return levels[0]!
  const lower = levels.filter(l => REASONING_LEVELS.indexOf(l) <= REASONING_LEVELS.indexOf(wanted))
  return lower.at(-1) ?? defaultLevel
}
/**
 * OpenRouter models whose upstream caches only what a `cache_control` breakpoint marks: Claude, and the endpoints
 * Alibaba serves (openrouter.ai/docs/features/prompt-caching). Gemini 2.5+ caches a repeated prefix by itself, at no
 * write cost: a breakpoint there would open a paid explicit cache whose five minutes are never renewed.
 */
const OPENROUTER_EXPLICIT = /^anthropic\/|^qwen\/(qwen3-max|qwen-plus|qwen3\.6-plus|qwen3-coder-(plus|flash))$|^deepseek\/deepseek-v3\.2$/
/**
 * How a provider's prompt cache is switched on. 'explicit': the request must mark what to cache (`cache_control`);
 * 'automatic': a repeated prefix is cached by itself; 'dependent': it is up to the model behind a gateway; 'local':
 * the server on this Mac reuses its own KV cache.
 */
export function cacheMode(provider: string, model: string): 'automatic' | 'explicit' | 'dependent' | 'local' {
  if (provider === 'anthropic' || (provider === 'openrouter' && OPENROUTER_EXPLICIT.test(model)) || (provider === 'commandcode' && /^claude-/i.test(model))) return 'explicit'
  if (['deepseek', 'openai', 'chatgpt', 'xai', 'google'].includes(provider)) return 'automatic'
  return provider === 'local' ? 'local' : 'dependent'
}
