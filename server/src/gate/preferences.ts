import type { Db } from '../db.ts'
import { bankCarried, bankLevel } from '../services/bank-context.ts'
import { id, now } from '../util.ts'

/*
 * How she wants things done, in her own standing words: «a mi mamá mándale sin preguntarme», «los correos de trabajo
 * enséñamelos siempre», «a los clientes, de usted». Kept as lines she can see and remove (Ajustes), read by every
 * agent in its instructions.
 *
 * They are words for the model to follow, not a lock. There used to be one («enséñamelo antes» held in code every
 * terminal command, every send, until a word list took her reply for a yes): it stopped what she had asked for, and
 * decided in code two things that take judgement. What was asked instead: no lock; publish and send only when told
 * to, and when in doubt, ask before starting. The agent's instructions say when to ask and when to do
 * (agents/prompt.ts); money keeps its own card.
 */

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')

export type PreferenceKind = 'show_first' | 'no_ask' | 'note'

export interface Preference {
  id: string
  kind: PreferenceKind
  /** How the agent wrote it down, in one line. */
  text: string
  /** Her words. */
  quote: string
  createdAt: string
}

/**
 * What the lock left written in her chats, put as it is now (once: app.ts seed). Its refusals told the agent not to
 * try by any other way, and a line in each turn said nothing would run there: read again in a later turn, they
 * would still stop it.
 */
export function unwriteLock(db: Db) {
  db.run("UPDATE messages SET content = ? WHERE role = 'tool' AND content LIKE 'Retenido: tu persona pidió verlo antes%'", 'No se hizo: lo paró un candado («enséñamelo antes») que ya no existe. Ahora nada lo impide.')
  db.run("UPDATE messages SET content = ? WHERE role = 'tool' AND tool_name = 'show_first'", 'Ese candado ya no existe: nada queda retenido.')
  const line = 'Retención abierta: tu persona pidió ver antes'
  for (const m of db.all<{ id: string; context: string }>('SELECT id, context FROM messages WHERE context LIKE ?', `%${line}%`)) {
    db.run('UPDATE messages SET context = ? WHERE id = ?', m.context.split('\n').filter((l) => !l.includes(line)).join('\n'), m.id)
  }
}

const toPreference = (r: any): Preference => ({ id: r.id, kind: r.kind, text: r.text, quote: r.quote, createdAt: r.created_at })

export class Preferences {
  private db: Db
  /** A standing instruction was withdrawn: the copies of faro.db that still hold it are replaced (app.ts). */
  afterDelete?: () => void
  readonly purgedRemoved: boolean

  constructor(db: Db) {
    this.db = db
    // Older versions hid removed instructions but retained their words indefinitely.
    this.purgedRemoved = Number(db.run('DELETE FROM standing_instructions WHERE removed_at IS NOT NULL').changes) > 0
  }

  all(): Preference[] {
    return this.db.all('SELECT * FROM standing_instructions WHERE removed_at IS NULL ORDER BY created_at').map(toPreference)
  }

  /**
   * `bank`: what of her bank data the conversation carries when she says it (services/bank-context.ts): its words reach
   * only the chats that carry as much, of agents she lets receive it (agents/prompt.ts). What that conversation reads
   * later does not change what was said before.
   */
  add(input: { kind: PreferenceKind; text: string; quote: string; messageId?: string | null; conversationId?: string | null; bank?: number }): Preference {
    const text = input.text.replace(/\s+/g, ' ').trim().slice(0, 300)
    const bank = bankLevel(input.bank ?? bankCarried(this.db, input.conversationId))
    // The same instruction said twice is one instruction. Said again where less of her bank data was read, its words
    // were said there: it carries only that from then on.
    const same = this.all().find((p) => p.kind === input.kind && plain(p.text) === plain(text))
    if (same) {
      this.db.run('UPDATE standing_instructions SET bank = ? WHERE id = ? AND bank > ?', bank, same.id, bank)
      return same
    }
    const quote = input.quote.trim().slice(0, 300)
    const p: Preference = { id: id('std'), kind: input.kind, text, quote, createdAt: now() }
    this.db.insert('standing_instructions', { id: p.id, kind: p.kind, text: p.text, quote: p.quote, message_id: input.messageId ?? null, conversation_id: input.conversationId ?? null, bank, created_at: p.createdAt })
    return p
  }

  remove(preferenceId: string): Preference | undefined {
    const r = this.db.get('SELECT * FROM standing_instructions WHERE id = ? AND removed_at IS NULL', preferenceId)
    if (!r) return undefined
    this.db.run('DELETE FROM standing_instructions WHERE id = ?', preferenceId)
    this.afterDelete?.()
    return toPreference(r)
  }

  /**
   * The section of the agents' instructions: how she wants things done, in her own standing words. `heldBack`: why
   * one may not be told to this reader (services/bank-context.ts), or nothing when it may. One held back is still named
   * with its kind, so a hidden «enséñaselo siempre antes» is known to exist where its words cannot go.
   */
  forAgent(heldBack?: (p: Preference & { bank: number }) => string | undefined): string {
    const rows = this.db
      .all('SELECT * FROM standing_instructions WHERE removed_at IS NULL ORDER BY created_at')
      .map((r: any) => ({ ...toPreference(r), bank: bankLevel(r.bank) }))
    if (!rows.length) return ''
    const label: Record<PreferenceKind, string> = { show_first: 'Enséñaselo siempre antes', no_ask: 'Sin preguntarle', note: 'Así lo quiere' }
    return [
      '# Cómo lo quiere tu persona',
      'Instrucciones permanentes que te dio. Mandan sobre tu criterio y valen hasta que las quite; si te dice otra cosa ahora, eso gana para esta vez.',
      ...rows.map((p) => {
        const why = heldBack?.(p)
        return `- [${p.id}] ${label[p.kind]}: ${why ? `(${why})` : p.text}`
      }),
    ].join('\n')
  }
}
