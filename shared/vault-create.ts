/** Non-secret, server-owned request for a private account form. A draft is never a saved credential. */
export type VaultAuthMethod = 'password' | 'email_code'
export interface VaultCreateFields {
  label?: string
  domain?: string
  username?: string
  authMethod: VaultAuthMethod
}
/**
 * The sites in the form that she did not write herself in the chat: Faro proposed them (it deduced them, or read them on
 * a page or in an email). The form says so, and prominently for those new to her (never named, opened or saved with
 * Faro) and those named like a site she knows under another ending (server/src/tools/provenance.ts knownSite).
 */
export interface VaultSiteNotes {
  proposed: string[]
  unfamiliar: string[]
  lookalike: string[]
}
export interface VaultCreateRequest {
  id: string
  conversationId: string
  agentId: string
  agentName: string
  status: 'pending' | 'saved' | 'cancelled' | 'expired'
  fields: VaultCreateFields
  token: string
  createdAt: string
  updatedAt: string
  expiresAt: string
  itemId: string | null
  siteNotes?: VaultSiteNotes
}
function readSiteNotes(value: unknown): VaultSiteNotes | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const n = value as VaultSiteNotes
  const sites = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 20 && v.every(s => typeof s === 'string' && !!s && s.length <= 253)
  if (Object.keys(n).some(k => !['proposed', 'unfamiliar', 'lookalike'].includes(k)) || !sites(n.proposed) || !sites(n.unfamiliar) || !sites(n.lookalike)) return
  if (![...n.unfamiliar, ...n.lookalike].every(s => n.proposed.includes(s))) return
  return n
}
export function readVaultCreateRequest(value: unknown): VaultCreateRequest | undefined {
  if (!value || typeof value !== 'object') return
  const r = value as VaultCreateRequest
  if (typeof r.id !== 'string' || typeof r.conversationId !== 'string' || typeof r.agentId !== 'string' || typeof r.agentName !== 'string'
    || !['pending', 'saved', 'cancelled', 'expired'].includes(r.status) || !r.fields || !['password', 'email_code'].includes(r.fields.authMethod)
    || Object.keys(r.fields).some(k => !['label', 'domain', 'username', 'authMethod'].includes(k))
    || [r.fields.label, r.fields.domain, r.fields.username].some(v => v !== undefined && typeof v !== 'string')
    || typeof r.token !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.token)
    || ![r.createdAt, r.updatedAt, r.expiresAt].every(v => typeof v === 'string' && Number.isFinite(Date.parse(v)))
    || !(r.itemId === null || typeof r.itemId === 'string')
    || (r.siteNotes !== undefined && !readSiteNotes(r.siteNotes))) return
  return r
}
