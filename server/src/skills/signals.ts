import type { Db } from '../db.ts'
import { normalize } from '../memory/memory.ts'
import { herWord } from '../../../shared/her-words.ts'
import { parseJson } from '../util.ts'

/*
 * What in a conversation says there is something to learn: the work the agent did (tool calls, not model calls:
 * DeepSeek runs thirteen tools in four calls), and her own words — an explicit «acuérdate / a partir de ahora / la
 * próxima vez», or a correction of a task's result («No, siempre en euros»). It is the honest equivalent of Hermes'
 * `/learn` without a command: she never has to know it exists.
 */

export { herWord }

/** Tools that only keep the books (memory, skills, notes, questions, the schedule): calling them is not a task. */
const BOOKKEEPING = new Set([
  'skills_list',
  'skill_view',
  'skill_manage',
  'conversation_recall',
  'memory_search',
  'memory_remember',
  'memory_update',
  'memory_about',
  'agent_note',
  'notify_user',
  'plan_check',
  'ask_person',
  'task_list',
  'agent_directory',
  'agent_task_status',
  'board_read',
])

export const isWorkTool = (name: string | null | undefined) => !!name && !BOOKKEEPING.has(name)

/** Faro's own presentation tools: their results are what the agent drew, never something read from outside. */
const PRESENTATION = new Set(['show_chart', 'show_slides', 'show_table', 'show_image', 'ask_resolve'])

/** A tool whose result may carry what was read from outside (a web, a mail, a connector): what observe() looks at. */
export const readsOutside = (name: string | null | undefined) => isWorkTool(name) && !PRESENTATION.has(String(name))

/** Her explicit request to learn: «acuérdate», «a partir de ahora», «la próxima vez», «hazlo siempre así». */
const LEARN =
  /\b(?:acuerdate|acuerdese|recuerdalo|recuerda (?:que|esto|hacerlo|siempre|para)|aprendete|aprende (?:a|esto|como|lo)|apuntate|apuntalo|guardatelo|guardalo|guardala|guarda(?:te)? (?:esto|esta|este|eso|lo)|tenlo en cuenta|tenlo presente|a partir de ahora|de ahora en adelante|desde ahora|en adelante|la proxima vez|las proximas veces|para la proxima|de aqui en adelante|siempre asi|cada vez que|remember (?:this|that|to|how|for)|learn (?:this|that|how to)|save (?:this|that)|keep (?:this|that|it) in mind|from now on|going forward|next time|for future (?:use|reference)|always do (?:it|this) (?:this|that) way|whenever (?:you|i|we))\b/

/** A correction or a standing preference about a result («No, siempre en euros», «así no», «mejor ordenado por precio»). */
const CORRECTION =
  /(?:^|[.!?¡¿]\s*)(?:no|nop|nope)\b[\s,.!]|\b(?:usa|utiliza|use)\b[^.!?\n]{1,80}\s+(?:no|not)\b|\b(?:asi no|eso no|otra vez no|no me (?:pongas|des|hagas|muestres|busques|mandes|incluyas|metas|saques|digas|resumas)|deja de|no vuelvas a|te he dicho|prefiero|preferiria|siempre (?:en|con|sin|que|ordenad\w*|agrupad\w*|los|las|el|la|de|desde|antes|despues|primero)|nunca (?:me|pongas|uses|incluyas|busques|antes)|solo (?:quiero|los|las|lo)|quitame|quita (?:la|el|los|las)|sin (?:la|el|los|las) (?:publicidad|anuncios|propaganda)|demasiado (?:largo|corto|largos|cortos)|mas (?:corto|breve|largo|claro)|ordenad\w* (?:por|de)|agrupad\w* (?:por|en)|i (?:would )?prefer|not (?:like|that way)|stop (?:doing|using|including|showing|sending)|do not (?:show|include|send|use)|don['’]t (?:show|include|send|use)|always (?:in|with|without|sort|group)|never (?:include|use|send|show)|too (?:long|short|verbose)|(?:sort|group) (?:it |them )?by)\b/

export interface Signals {
  /** She asked to learn, in so many words. */
  learn: boolean
  /** She corrected a result or stated how she wants it, in a conversation where work was done. */
  correction: boolean
  /** The same words, whether or not work was done here (a routine's result she answers in its conversation). */
  corrected: boolean
  /** Calls to tools that do work, and how many different ones, since the mark. */
  workCalls: number
  workTools: number
  /** The agent wrote a preference to memory or its notebook in a stretch where it also worked. */
  noted: boolean
}

/** What happened in a conversation after `seq` (the trigger's mark). Reads only roles, sources, tool names and her words. */
export function signalsSince(db: Db, conversationId: string, seq: number): Signals {
  // Only user messages' text is read (tool results can be long, and they are never a signal).
  const rows = db.all<{ role: string; source: string; hidden: number; content: string; tool_name: string | null; tool_calls: string | null }>(
    "SELECT role, source, hidden, CASE WHEN role = 'user' THEN content ELSE '' END AS content, tool_name, tool_calls FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq",
    conversationId,
    seq,
  )
  let workCalls = 0
  const distinct = new Set<string>()
  let noted = false
  let learn = false
  let corrected = false
  for (const r of rows) {
    if (r.role === 'tool' && isWorkTool(r.tool_name)) {
      workCalls++
      distinct.add(String(r.tool_name))
    }
    if (r.role === 'assistant' && r.tool_calls) {
      for (const c of parseJson<{ name?: string; arguments?: string }[]>(r.tool_calls, [])) {
        if (c.name === 'agent_note') noted = true
        if (c.name === 'memory_remember') {
          const kind = parseJson<{ kind?: string }>(c.arguments ?? '', {}).kind
          if (!kind || ['preference', 'instruction', 'routine'].includes(kind)) noted = true
        }
      }
    }
    if (herWord({ role: r.role, hidden: !!r.hidden, source: r.source })) {
      const t = normalize(r.content)
      if (LEARN.test(t)) learn = true
      if (CORRECTION.test(t)) corrected = true
    }
  }
  const worked = workCalls > 0
  return { learn, correction: corrected && worked, corrected, workCalls, workTools: distinct.size, noted: noted && worked }
}

/** Whether her words (one text) ask to learn or correct something: the review's «she taught this». */
export function teaches(texts: string[]): boolean {
  return texts.some((t) => {
    const n = normalize(t)
    return LEARN.test(n) || CORRECTION.test(n)
  })
}
