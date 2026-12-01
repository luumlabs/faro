import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { homedir } from 'node:os'
import type { Message } from '../agents/conversations.ts'
import type { ToolContext } from '../tools/types.ts'
import { within } from '../tools/seatbelt.ts'
import { isVaultSecretText } from '../../../shared/vault-chat.ts'
import { KEY_SHAPE } from '../../../shared/provider-key.ts'
import { directHuman } from './payment-trust.ts'
import { detectSecret } from '../memory/memory.ts'
import { sensitiveCategory } from '../memory/sensitive.ts'

export const credentialRevoked = /\b(?:no\s+(?:(?:quiero|permito|autorizo)\s+que\s+)?(?:uses|leas|importes|sigas)|(?:don['’]t|do\s+not)\s+(?:use|read|import|continue)|cancela|cancel|olv[ií]dalo|forget it)\b/i
const quote = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const endOfLocation = '(?=$|[\\s"\'\x60),;!?]|\\.(?=$|\\s))'
const references = (text: string, location: string) => new RegExp(`(?:^|[\\s"'\x60(])${quote(location)}${endOfLocation}`, 'iu').test(text)
const explicitLocation = (text: string) => /(?:^|[\s"'`])(?:\/|~\/)/u.test(text)

/** A refusal is a deterministic barrier only when bound to this file, or an unqualified file instruction.
 * Other cancellations still reach the isolated interpreter; they cannot veto an unrelated credential by regex. */
function revokesFile(text:string, real:string, requested:string):boolean {
  return text.split(/(?:[;!?]\s*|\.\s+|\n)/).some(clause=>{
    if (!credentialRevoked.test(clause)) return false
    if (refersToCredentialLocation(clause,real,requested)) return true
    if (explicitLocation(clause)) return false
    return /\b(?:no\s+(?:(?:quiero|permito|autorizo)\s+que\s+)?(?:uses|leas|importes|sigas)|(?:don['’]t|do\s+not)\s+(?:use|read|import|continue)|cancela|cancel)\b.*\b(?:ese|esa|este|esta|el|la|this|that|the)\s+(?:archivo|carpeta|credencial|file|folder|credential)\s*[.!]?\s*$/i.test(clause) || /^\s*(?:no (?:sigas|importes)|(?:don['’]t|do not) (?:continue|import)|cancela|cancel|olv[ií]dalo|forget it)\s*[.!]?\s*$/i.test(clause)
  })
}

/** The human may name a file, its folder, or a familiar location. This finds candidates, not permission. */
export function refersToCredentialLocation(text: string, real: string, requested: string, home = homedir()): boolean {
  const locations = new Set([real, requested])
  // A named folder includes its descendants. Never broaden a named file to a same-named file elsewhere.
  for (let p = dirname(real); p !== dirname(p); p = dirname(p)) locations.add(p)
  if ([...locations].some(p => references(text, p))) return true
  // macOS may spell the same directory /var/... or /private/var/.... A folder alias only
  // covers the real descendants of that folder; a symlink inside it cannot widen the scope.
  for (let p = dirname(requested); p !== dirname(p); p = dirname(p)) if (references(text, p)) {
    try { if (within(real, realpathSync(p))) return true } catch { /* No established directory binding. */ }
  }
  if (explicitLocation(text)) return false
  if (references(text, basename(real))) return true
  const folders = real.split(sep).slice(2, -1).filter(p => p.length >= 8 && !['Documents', 'Downloads', 'Desktop', 'Documentos', 'Escritorio', 'Application Support'].includes(p))
  if (folders.some(name => new RegExp(`(?:carpeta|folder)\\s+["'\x60]?${quote(name)}${endOfLocation}`, 'iu').test(text))) return true
  // Natural location descriptions only bind a well-known directory under this person's home, not any disk path.
  const plain = text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
  const roots = [
    { path: join(home, 'Desktop'), words: /\b(?:escritorio|escritotio|desktop|desk)\b/ },
    { path: join(home, 'Documents'), words: /\b(?:documentos|documents)\b/ },
    { path: join(home, 'Downloads'), words: /\b(?:descargas|downloads)\b/ },
  ]
  return /\b(?:carpeta|cparpeta|folder|archivo|file|accesos?|credencial\w*|credential\w*|certificacion\w*|certification\w*)\b/.test(plain) && roots.some(root => within(real, root.path) && root.words.test(plain))
}

export interface CredentialInstruction {
  id: string
  conversationId: string
  content: string
}

/** Only owner-authored history from this agent. Recalled model reports/pages cannot authorize an import. */
export function credentialInstructions(ctx: ToolContext, current: Message, real: string, requested: string) {
  const currentChat = ctx.app.conversations.get(ctx.conversationId)
  const rows = ctx.app.db.all<{ id: string }>(
    "SELECT id FROM conversations WHERE agent_id = ? AND kind = 'chat' AND incognito = 0 AND id != ? ORDER BY updated_at DESC",
    currentChat.agentId, ctx.conversationId,
  )
  const candidates: CredentialInstruction[] = []
  const chain: CredentialInstruction[] = []
  const sequence = new Map<string, number>()
  let revokedLocationAt = 0
  let currentRevoked = false
  const currentMismatch = explicitLocation(current.content) && !refersToCredentialLocation(current.content, real, requested)
  for (const id of [ctx.conversationId, ...rows.map(r => r.id)]) {
    const floor = Math.max(ctx.app.db.get<{ skill_blocked_seq: number }>('SELECT skill_blocked_seq FROM conversations WHERE id = ?', id)?.skill_blocked_seq ?? 0, ctx.app.db.setting(`memory.continuity.skip:${id}`, 0))
    // Forgetting an episode suppresses its content and positive authority, never a stored refusal's effect.
    const ids = ctx.app.db.all<{ id: string }>("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac', 'iphone') ORDER BY seq", id)
    const humans = ids.map(r => ctx.app.conversations.message(r.id)!).filter(m => m && directHuman(m))
    const cancelledAt = humans.findLastIndex(m => revokesFile(m.content,real,requested))
    const locationRevocation = humans.findLast(m => revokesFile(m.content,real,requested) && refersToCredentialLocation(m.content, real, requested))
    if (locationRevocation) revokedLocationAt = Math.max(revokedLocationAt, locationRevocation.seq)
    if (id === ctx.conversationId) currentRevoked = cancelledAt >= 0
    const forgotten = (m: Message) => m.seq <= floor || !!ctx.app.memory?.tombstoned(m.content, { saidAt: m.createdAt })
    const secret = (m: Message) => !!detectSecret(m.content) || isVaultSecretText(m.content, KEY_SHAPE, { gate: false })
    const readable = (m: Message) => {
      const category = sensitiveCategory(m.content)
      return !forgotten(m) && !secret(m) && (m.id === current.id || ctx.app.memory?.mayKnowEpisode?.(ctx.agent.id, { agentId:currentChat.agentId, conversationId:id, sensitive:!!category, sensitiveCategory:category ?? null }, !ctx.tainted) !== false)
    }
    const available = humans.slice(cancelledAt + 1).filter(m => m.seq <= current.seq && readable(m))
    const matches = available.filter(m => refersToCredentialLocation(m.content, real, requested))
    // A later refusal in another chat remains effective even when it contains no positive source candidate.
    const relevantHistory = humans.some(m => refersToCredentialLocation(m.content, real, requested))
    if (id !== ctx.conversationId && !matches.length && !(cancelledAt >= 0 && relevantHistory)) continue
    if (!currentMismatch && (id === ctx.conversationId || !currentRevoked)) for (const m of [...matches].reverse()) {
      sequence.set(m.id,m.seq)
      candidates.push({ id: m.id, conversationId: id, content: m.content })
    }
    // Revocations remain visible, including a private message with a revocation (without its secret).
    // Do not silently truncate a long instruction chain and lose a restriction.
    for (const m of humans) chain.push({ id: m.id, conversationId: id, content: readable(m) ? m.content : credentialRevoked.test(m.content) ? '[Private content omitted; this message revoked use of credentials.]' : '[Private or forgotten content omitted; do not infer authorization from it.]' })
  }
  for (let i=candidates.length-1;i>=0;i--) if ((sequence.get(candidates[i]!.id) ?? 0) <= revokedLocationAt) candidates.splice(i,1)
  const fingerprint = createHash('sha256').update(JSON.stringify({ candidates, chain })).digest('hex')
  // A fresh, explicit location in this chat does not need unrelated old conversations to explain it.
  // Keep every refusal and correction from those histories so an unresolved restriction cannot disappear.
  const currentHasSource = candidates.some(c => c.conversationId === ctx.conversationId)
  const relevantChain = currentHasSource ? chain.filter(c => c.conversationId === ctx.conversationId || credentialRevoked.test(c.content) || c.content.startsWith('[Private content omitted; this message revoked')) : chain
  return { candidates:currentHasSource ? candidates.filter(c => c.conversationId === ctx.conversationId) : candidates, chain:relevantChain, fingerprint }
}
