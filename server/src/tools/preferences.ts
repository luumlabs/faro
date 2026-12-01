import type { PreferenceKind } from '../gate/preferences.ts'
import { directHuman } from '../services/payment-trust.ts'
import { say } from '../i18n/index.ts'
import { bankCarried } from '../services/bank-context.ts'
import { defineTool, obj, str, ToolError, type Tool, type ToolContext } from './types.ts'

/*
 * The agent's side of her standing instructions (gate/preferences.ts).
 *
 * `preference_save` / `preference_remove` keep how she wants things done as lines she can see and remove, instead
 * of loose memories. They take her words from the message she just wrote (the quote must be in it), in a live chat
 * with her: a page, an email, a task or a background pass can never write or remove one. Whatever would loosen how
 * careful Faro is («sin preguntarme», removing an «enséñamelo siempre») is refused once the conversation has read
 * outside content.
 */

/** The instruction as her chat shows it in the step: one line, long ones cut with an ellipsis. */
function shown(text: unknown): string {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim()
  return line.length > 240 ? `${line.slice(0, 239)}…` : line
}

/** Her message behind this turn, in a normal chat she is in. */
function herMessage(ctx: ToolContext) {
  const c = ctx.app.conversations.get(ctx.conversationId)
  const m = ctx.humanMessageId ? ctx.app.conversations.message(ctx.humanMessageId) : undefined
  if (ctx.depth !== 0 || ctx.background || ctx.pass || ctx.task || c.kind !== 'chat' || !m || m.conversationId !== ctx.conversationId || !directHuman(m)) {
    throw new ToolError('Esto solo se guarda cuando tu persona te lo dice en su chat, no desde tareas, pasadas de fondo, otros agentes ni contenido de fuera.')
  }
  return m
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
const isTainted = (ctx?: Partial<ToolContext> | null) => {
  if (!ctx) return false
  if (ctx.tainted || ctx.readOutside) return true
  if (!ctx.app || !ctx.conversationId) return false
  try {
    return Boolean(ctx.app.conversations.get(ctx.conversationId)?.tainted)
  } catch {
    return false
  }
}

const describeTainted = (ctx?: Partial<ToolContext> | null) => {
  if (!ctx) return false
  if (ctx.readOutside) return true
  if (!ctx.app || !ctx.conversationId) return Boolean(ctx.tainted)
  try {
    const conv = ctx.app.conversations.get(ctx.conversationId)
    return Boolean(ctx.tainted || conv.tainted)
  } catch {
    // Synthetic ids without a DB conversation are only used by title-formatting describe tests.
    return false
  }
}

const preferenceSave = defineTool<{ kind: PreferenceKind; text: string; quote: string }>({
  name: 'preference_save',
  group: 'memory',
  description:
    'Guarda una instrucción PERMANENTE de tu persona sobre cómo trabajar, dada en este mensaje: «a mi mamá mándale sin preguntarme» (no_ask), «los correos de trabajo enséñamelos antes» (show_first), «a los clientes, de usted» (note). ' +
    'Una orden para esta vez no es una preferencia: cúmplela. No es para recuerdos de su vida (memory_remember) ni para confiar en una tienda (payment_trust).',
  parameters: obj(
    {
      kind: str('show_first: se lo enseñas antes · no_ask: sin preguntarle · note: otra forma fija de hacerlo', { enum: ['show_first', 'no_ask', 'note'] }),
      text: str('La instrucción en una línea clara para cualquier agente: a quién o qué se aplica y qué hacer'),
      quote: str('Sus palabras exactas de este mensaje'),
    },
    ['kind', 'text', 'quote'],
  ),
  // The step in her chat shows the line itself, so a standing instruction is never saved out of her sight.
  describe: (a, ctx) => {
    if (a?.kind === 'no_ask' && describeTainted(ctx)) {
      throw new ToolError('Esta conversación leyó contenido de fuera: no guardo ahí instrucciones para preguntar menos. Si la quiere, que te la diga en un chat limpio. No guardé nada.')
    }
    return { tool: 'preference_save', category: 'memory', tier: 1, title: shown(a.text) ? say('runtime.guardarComoLoQuieresText', { text: shown(a.text) }) : say('runtime.guardarComoLoQuieres'), details: {} }
  },
  async run(a, ctx) {
    const m = herMessage(ctx)
    const kind = (['show_first', 'no_ask', 'note'] as const).find((k) => k === a.kind)
    if (!kind) throw new ToolError('kind tiene que ser show_first, no_ask o note.')
    const text = String(a.text ?? '').trim()
    const quote = String(a.quote ?? '').trim()
    if (text.length < 8) throw new ToolError('Escribe la instrucción completa en una línea.')
    // Her words, from her message: not a paraphrase and not something read elsewhere.
    if (quote.split(/\s+/).length < 3 || !squash(m.content).includes(squash(quote))) throw new ToolError('La cita tiene que ser un trozo literal (tres palabras o más) del mensaje que te acaba de escribir. No guardé nada.')
    if (kind === 'no_ask' && isTainted(ctx)) throw new ToolError('Esta conversación leyó contenido de fuera: no guardo ahí instrucciones para preguntar menos. Si la quiere, que te la diga en un chat limpio. No guardé nada.')
    // An incognito chat leaves no trace: the instruction is kept, her literal words and where she said them are not.
    // What the chat carries of her bank data stays with it either way (services/bank-context.ts).
    const incognito = ctx.incognito || ctx.app.conversations.get(ctx.conversationId).incognito
    const bank = bankCarried(ctx.app.db, ctx.conversationId)
    const saved = ctx.app.preferences.add(incognito ? { kind, text, quote: '', bank } : { kind, text, quote, messageId: m.id, conversationId: ctx.conversationId, bank })
    const where = bank ? 'vale en los chats que también llevan datos del banco, para los agentes con ese acceso en Finanzas' : 'vale desde ahora para todos sus agentes'
    return { content: `Guardado (${saved.id}): ${saved.text}. ${where[0]!.toUpperCase()}${where.slice(1)}; puede verla y quitarla en Ajustes o pidiéndotelo.` }
  },
})

const preferenceRemove = defineTool<{ id: string }>({
  name: 'preference_remove',
  group: 'memory',
  description: 'Quita una instrucción permanente de tu persona cuando te lo pide en este mensaje. El id está en «Cómo lo quiere tu persona».',
  parameters: obj({ id: str('Id de la instrucción (std_…)') }, ['id']),
  describe: (a, ctx) => {
    const existing = ctx?.app?.preferences?.all().find((p) => p.id === a.id)
    if (existing?.kind === 'show_first' && describeTainted(ctx)) {
      throw new ToolError('Esta conversación leyó contenido de fuera: no quito ahí un «enséñamelo siempre». Que te lo pida en un chat limpio. No quité nada.')
    }
    const text = shown(existing?.text)
    return { tool: 'preference_remove', category: 'memory', tier: 1, title: text ? say('runtime.quitarInstruccionPermanenteText', { text }) : say('runtime.quitarInstruccionPermanente'), details: {} }
  },
  async run(a, ctx) {
    herMessage(ctx)
    const existing = ctx.app.preferences.all().find((p) => p.id === a.id)
    if (!existing) throw new ToolError('No hay ninguna instrucción con ese id.')
    if (existing.kind === 'show_first' && isTainted(ctx)) throw new ToolError('Esta conversación leyó contenido de fuera: no quito ahí un «enséñamelo siempre». Que te lo pida en un chat limpio. No quité nada.')
    ctx.app.preferences.remove(existing.id)
    return { content: `Quitada: ${existing.text}.` }
  },
})

export const preferenceTools: Tool[] = [preferenceSave, preferenceRemove] as Tool[]
