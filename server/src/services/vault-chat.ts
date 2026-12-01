import type { App } from '../app.ts'
import { completeVaultLogin, isOneTimeCodeText, vaultChatFields, type VaultChatFields } from '../../../shared/vault-chat.ts'
import { say } from '../i18n/index.ts'
import { UserError } from '../util.ts'
import { directHuman } from './payment-trust.ts'

/** Receives a credential before history, queues, reflection, logging or any model request can see its value. */
async function saveOnce(app: App, conversationId: string, fields: VaultChatFields, requestId?: string) {
  const conversation = app.conversations.get(conversationId)
  const human = app.conversations.messages(conversationId, { includeHidden: true }).filter(directHuman).at(-1)
  if (Object.values(fields).some((v) => v !== undefined && typeof v !== 'string') || !completeVaultLogin(fields)) throw new UserError(say('vault.chatFaltanDatos'), 422)
  if ((fields.password?.length ?? 0) > 10000 || fields.username.length > 1000 || fields.domain.length > 4000 || (fields.label?.length ?? 0) > 120) throw new UserError(say('vault.chatSolicitudInvalida'))
  if (fields.password && [fields.domain, fields.username, fields.label ?? ''].some((s) => s.includes(fields.password!))) throw new UserError(say('vault.chatSecretoEnMetadata'))
  if (requestId && !/^[a-zA-Z0-9_-]{12,100}$/.test(requestId)) throw new UserError(say('vault.chatSolicitudInvalida'))
  const key = requestId ? `vault.chat.receipt:${conversationId}:${requestId}` : undefined
  const previous = key ? app.db.setting<{ itemId: string } | null>(key, null) : null
  if (previous) return { vaultSaved: true, itemId: previous.itemId }
  // A credential intentionally given in this agent's chat belongs to that agent, not every member of the team.
  let item
  try { item = await app.vault.addLogin({ ...fields, domain: fields.domain, username: fields.username.trim(), password: fields.password, agents: [conversation.agentId] }) }
  catch { throw new UserError(say('vault.chatNoSeGuardo')) }
  app.db.tx(() => {
    if (key) app.db.setSetting(key, { itemId: item.id })
    // Only a receipt is stored, even in the run queue and in later summaries. No original text/images are saved.
    app.conversations.add(conversationId, { role: 'user', source: 'vault-receipt', content: say('vault.chatEntrega'), meta: { vaultItem: item.id } })
    app.conversations.add(conversationId, { role: 'assistant', source: 'vault-receipt', content: say('vault.chatGuardado', { label: item.label }), meta: { vaultItem: item.id } })
  })
  if (human && app.runtime?.resume) app.runtime.resume(conversationId, `La cuenta «${item.label}» ya está guardada en el Cofre (id ${item.id}). Retoma el encargo pendiente; usa vault_accounts o browser_fill_login. No pidas repetir correo ni contraseña.`, 'vault-receipt', false, !!conversation.incognito, human.id)
  return { vaultSaved: true, itemId: item.id }
}

const inFlight = new WeakMap<App, Map<string, Promise<{ vaultSaved: boolean; itemId: string }>>>()
export function saveChatLogin(app: App, conversationId: string, fields: VaultChatFields, requestId?: string) {
  const key = requestId ? `${conversationId}:${requestId}` : undefined
  if (!key) return saveOnce(app, conversationId, fields, requestId)
  const calls = inFlight.get(app) ?? new Map()
  inFlight.set(app, calls)
  if (calls.has(key)) return calls.get(key)!
  const result = saveOnce(app, conversationId, fields, requestId).finally(() => calls.delete(key))
  calls.set(key, result)
  return result
}

export async function saveChatLoginText(app: App, conversationId: string, text: string, requestId?: string) {
  if (isOneTimeCodeText(text)) throw new UserError(say('vault.oneTimeCodePrivate'), 422)
  return saveChatLogin(app, conversationId, vaultChatFields(text), requestId)
}
