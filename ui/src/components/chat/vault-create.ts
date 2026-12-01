import { readVaultCreateRequest, type VaultCreateRequest } from '../../../../shared/vault-create.ts'
import { completeVaultLogin, isOneTimeCodeText, vaultChatFields } from '../../../../shared/vault-chat.ts'
import { registrable } from '../site.ts'

/*
 * The private account forms of a conversation, without their screen (ui/test/vault-create.test.ts): what a form may send, which
 * of the server's answers counts as «guardada», and what of a message that looked like a login may be shown again.
 *
 * A password never passes through here except inside `accountFields`, on its way from the form's own field to the
 * request body; nothing in this file keeps one.
 */

/** Only these fields go to the private route; a method without a password never carries one. */
export function accountFields(values: Record<string, string | undefined>) {
  const authMethod = values.authMethod === 'email_code' ? ('email_code' as const) : ('password' as const)
  return {
    domain: values.domain?.trim() ?? '',
    username: values.username?.trim() ?? '',
    ...(values.label?.trim() ? { label: values.label.trim() } : {}),
    authMethod,
    ...(authMethod === 'password' ? { password: values.password ?? '' } : {}),
  }
}

export function accountComplete(values: Record<string, string | undefined>): boolean {
  const fields = accountFields(values)
  return !!fields.domain && !!fields.username && (fields.authMethod === 'email_code' || !!fields.password)
}

/**
 * The sites of an account Faro prepared, one by one, as the server wrote them (it joins them with commas). The card
 * shows each on a line of its own — a field of one line would hide all but the first — and she can take one away, or
 * change them in a field filled with them: what is saved is what she read, or what she wrote.
 */
export function accountSites(domain: string | undefined): string[] {
  const sites: string[] = []
  for (const raw of String(domain ?? '').split(/[,;\n]+/)) {
    const site = raw.trim().replace(/\s+/g, ' ')
    if (site && !sites.includes(site)) sites.push(site)
  }
  return sites.slice(0, 20)
}

/**
 * What a prepared account is called on its card: the site itself — the registrable domain all its sites belong to —
 * and never the name the model gave it, which is free text («Santander» over evil.example). Sites of more than one
 * owner have no single name: the card then names none and the lines say them all.
 */
export function accountHeading(sites: string[]): string | undefined {
  const owners = new Set(sites.map((s) => (/^[^\s/@]+\.[^\s/@]+$/.test(s) ? registrable(s) : s.toLowerCase())))
  return owners.size === 1 ? [...owners][0] : undefined
}

/** Reject other chats and agents, and keep a newer terminal state if a slower answer still says «pending». */
export function mergeVaultRequests(current: VaultCreateRequest[], incoming: unknown[], conversationId: string, agentId: string): VaultCreateRequest[] {
  const requests = new Map(current.filter((r) => r.conversationId === conversationId && r.agentId === agentId).map((r) => [r.id, r]))
  for (const value of incoming) {
    const next = readVaultCreateRequest(value)
    if (!next || next.conversationId !== conversationId || next.agentId !== agentId) continue
    const previous = requests.get(next.id)
    if (previous && (Date.parse(previous.updatedAt) > Date.parse(next.updatedAt) || (previous.status !== 'pending' && next.status === 'pending'))) continue
    // Field by field: whatever else an answer carried (a password someone put there by mistake) is not kept.
    requests.set(next.id, {
      id: next.id,
      conversationId: next.conversationId,
      agentId: next.agentId,
      agentName: next.agentName,
      status: next.status,
      fields: { ...next.fields },
      token: next.token,
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
      expiresAt: next.expiresAt,
      itemId: next.itemId,
      ...(next.siteNotes ? { siteNotes: { proposed: [...next.siteNotes.proposed], unfamiliar: [...next.siteNotes.unfamiliar], lookalike: [...next.siteNotes.lookalike] } } : {}),
    })
  }
  return [...requests.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
}

/** Still hers to fill in: pending on the server and not past its time on this clock. */
export function requestPending(request: VaultCreateRequest, now = Date.now()): boolean {
  return request.status === 'pending' && Date.parse(request.expiresAt) > now
}

/** «Guardada» is said only when the answer is the receipt of the very form she reviewed. */
export function savedVaultReceipt(value: unknown, expected: VaultCreateRequest): VaultCreateRequest | undefined {
  if (!value || typeof value !== 'object') return
  const result = value as { vaultSaved?: unknown; itemId?: unknown; request?: unknown }
  const request = readVaultCreateRequest(result.request)
  if (
    result.vaultSaved !== true ||
    typeof result.itemId !== 'string' ||
    !result.itemId ||
    !request ||
    request.status !== 'saved' ||
    request.itemId !== result.itemId ||
    request.id !== expected.id ||
    request.token !== expected.token ||
    request.conversationId !== expected.conversationId ||
    request.agentId !== expected.agentId
  )
    return
  return request
}

export function cancelledVaultReceipt(value: unknown, expected: VaultCreateRequest): VaultCreateRequest | undefined {
  const request = readVaultCreateRequest(value)
  if (!request || request.status !== 'cancelled' || request.id !== expected.id || request.token !== expected.token || request.conversationId !== expected.conversationId || request.agentId !== expected.agentId || request.itemId !== null) return
  return request
}

/** The answer of the conversation's own login route: saved, with the item it became. */
export function savedChatLogin(value: unknown): boolean {
  const r = value as { vaultSaved?: unknown; itemId?: unknown } | null
  return !!r && typeof r === 'object' && r.vaultSaved === true && typeof r.itemId === 'string' && !!r.itemId
}

// ── A message that looked like a login ──

export interface LoginPrefill {
  domain?: string
  username?: string
  authMethod?: 'password' | 'email_code'
}

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
const EMAIL = /^[^\s@]{1,64}@(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i

/** Whether her words already are a whole login (then they go by the private store path, and no form is needed). */
export function loginComplete(text: string): boolean {
  return !isOneTimeCodeText(text) && completeVaultLogin(vaultChatFields(text))
}

/**
 * What of her message may be written again in the private form: where (a host) and who (an email address), and
 * only when they are unmistakably that. The password is never among them — she types it once more, in the form's
 * own field — and neither is anything that holds it or that could be a secret read as a name.
 */
export function loginPrefill(text: string): LoginPrefill {
  if (isOneTimeCodeText(text)) return {}
  const fields = vaultChatFields(text)
  const secret = typeof fields.password === 'string' && fields.password ? fields.password : undefined
  const clean = (value: unknown, shape: RegExp): string | undefined => {
    if (typeof value !== 'string') return undefined
    const v = value.trim()
    if (!v || v.length > 254 || !shape.test(v) || (secret && (v.includes(secret) || secret.includes(v)))) return undefined
    return v
  }
  const host = typeof fields.domain === 'string' ? fields.domain.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : undefined
  const domain = clean(host, HOST)
  const username = clean(fields.username, EMAIL)
  return { ...(domain ? { domain } : {}), ...(username ? { username } : {}), ...(fields.authMethod === 'email_code' ? { authMethod: 'email_code' as const } : {}) }
}

/** The sentence for a private form that could not save, by what the server answered — never by what was typed. */
export function saveProblem(status: number | undefined, errorName?: string): 'missing' | 'changed' | 'failed' | 'unproven' {
  // From the iPhone a save carries her Face ID: cancelled or locked out, nothing was sent.
  if (errorName === 'FaceIdError') return 'unproven'
  return status === 422 || status === 400 ? 'missing' : status === 409 || status === 404 || status === 403 ? 'changed' : 'failed'
}
