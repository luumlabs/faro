import { createHash, randomBytes } from 'node:crypto'
import { UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * "Connect with OpenRouter": OpenRouter's PKCE flow gives this Mac its own API key after the person signs in,
 * so nobody copies and pastes keys. The callback comes back to this server on localhost; a one-time state in
 * the callback URL ties it to the request that started it.
 */

const pending = new Map<string, { verifier: string; expires: number }>()

function base64url(b: Buffer) {
  return b.toString('base64url')
}

export function startOpenRouterAuth(port: number): { url: string } {
  for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k)
  const state = base64url(randomBytes(18))
  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  pending.set(state, { verifier, expires: Date.now() + 15 * 60_000 })
  const callback = `http://localhost:${port}/api/providers/openrouter/callback?s=${state}`
  const url = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callback)}&code_challenge=${challenge}&code_challenge_method=S256`
  return { url }
}

export async function finishOpenRouterAuth(state: string, code: string): Promise<string> {
  const p = pending.get(state)
  pending.delete(state)
  if (!p || p.expires < Date.now()) throw new UserError(say('openrouterOauth.esteInicioDeSesionCaduco'), 400)
  if (!code) throw new UserError(say('openrouterOauth.openrouterNoDevolvioElCodigo'), 400)
  const res = await fetch('https://openrouter.ai/api/v1/auth/keys', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, code_verifier: p.verifier, code_challenge_method: 'S256' }),
    signal: AbortSignal.timeout(20_000),
  })
  const body: any = await res.json().catch(() => ({}))
  if (!res.ok || typeof body.key !== 'string') throw new UserError(body?.error?.message ?? `OpenRouter respondió ${res.status}`, 502)
  return body.key
}

/**
 * A model that works on this account right away. New OpenRouter accounts have no credit, and a paid model would
 * fail on the first message; free models (":free") that can use tools work without any. With credit, the usual
 * recommendation stays.
 */
export async function pickOpenRouterModel(key: string, preferred = 'deepseek/deepseek-chat'): Promise<{ model: string; free: boolean }> {
  const headers = { authorization: `Bearer ${key}` }
  const credits: any = await fetch('https://openrouter.ai/api/v1/credits', { headers, signal: AbortSignal.timeout(15_000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
  const remaining = credits?.data ? Number(credits.data.total_credits ?? 0) - Number(credits.data.total_usage ?? 0) : NaN
  const list: any[] = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(20_000) })
    .then((r) => (r.ok ? r.json() : { data: [] }))
    .then((b) => b.data ?? [])
    .catch(() => [])
  const usesTools = (m: any) => (m.supported_parameters ?? []).includes('tools')
  if (!(remaining <= 0)) return { model: list.some((m) => m.id === preferred) || !list.length ? preferred : (list.find((m) => usesTools(m) && /^(deepseek|qwen|google)\//.test(m.id))?.id ?? preferred), free: false }
  // Strongest known free families first; anything else free with tools after, by context size.
  const families = ['deepseek/', 'qwen/', 'nvidia/nemotron-3-ultra', 'google/gemma-4-31b', 'google/', 'nvidia/', 'meta-llama/', 'mistralai/']
  const free = list
    .filter((m) => String(m.id).endsWith(':free') && usesTools(m))
    .sort((a, b) => {
      const fa = families.findIndex((f) => a.id.startsWith(f))
      const fb = families.findIndex((f) => b.id.startsWith(f))
      return (fa < 0 ? 99 : fa) - (fb < 0 ? 99 : fb) || Number(b.context_length ?? 0) - Number(a.context_length ?? 0)
    })
  return free[0] ? { model: free[0].id, free: true } : { model: preferred, free: false }
}
