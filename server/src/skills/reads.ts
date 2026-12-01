import type { App } from '../app.ts'
import { parseJson, sha256 } from '../util.ts'

/**
 * Foreground read versions come from actual tool results still in the conversation's window, not model arguments.
 * Nothing extra is cached or persisted: deleting, forgetting and compaction already scrub these messages.
 */
export function foregroundReads(app: App, agentId: string, conversationId: string, operations: unknown): Map<string, string> {
  const marks = new Map<string, string>()
  if (!Array.isArray(operations)) return marks
  const since = app.db.get<{ summary_until: number }>('SELECT summary_until FROM conversations WHERE id = ?', conversationId)?.summary_until ?? 0
  for (const op of operations) {
    if (!op || typeof op.name !== 'string') continue
    // An archived package may be read and then restored + edited atomically in this same call.
    const skill = app.skills.store.named(agentId, op.name.trim())
    if (!skill) continue
    const path = typeof op.file_path === 'string' && op.file_path.trim() ? op.file_path.trim() : undefined
    const prefix = path ? `<archivo habilidad="${skill.name}" path="${path}">\n` : `<habilidad name="${skill.name}">\n`
    const end = path ? '\n</archivo>' : '\n</habilidad>'
    const row = app.db.get<{ content: string; meta: string | null }>(
      "SELECT content, meta FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name = 'skill_view' AND seq > ? AND substr(content, 1, ?) = ? ORDER BY seq DESC LIMIT 1",
      conversationId, since, prefix.length, prefix,
    )
    const at = row?.content.lastIndexOf(end) ?? -1
    if (row && at >= prefix.length) {
      const original = parseJson<{ skillRead?: { skillId?: string; path?: string; hash?: string } }>(row.meta, {})?.skillRead
      const hash = original?.skillId === skill.id && original.path === (path ?? 'SKILL.md') && /^[a-f0-9]{64}$/.test(original.hash ?? '') ? original.hash! : sha256(row.content.slice(prefix.length, at).trim())
      marks.set(`${skill.id}|${path ?? 'SKILL.md'}`, hash)
    }
  }
  return marks
}
