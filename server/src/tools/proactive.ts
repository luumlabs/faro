import { defineTool, obj, str, num, bool, ToolError, type ToolContext } from './types.ts'
import { isHers } from '../services/basics.ts'
import { assertSafeAsk, createAsk, NIGHT_REASONS, resolveAsk, weightOf, type Origin } from '../services/attention.ts'
import { ownActivity } from '../services/own-activity.ts'
import { checkRoutine, recordProposal, ROUTINE_CHOICES } from '../services/automations.ts'
import { cancelCheck, isBackgroundConversation, planCheck } from '../services/vigia.ts'
import { lastPresence, validTime } from '../services/rhythm.ts'
import { id } from '../util.ts'
import { language, say } from '../i18n/index.ts'

/*
 * The agent's side of proactivity v2 (docs/proactividad-v2.md): asking with options (ask_person), closing a question
 * she answered by typing (ask_resolve) and planning its own next look (plan_check, or taking one back). None needs an
 * approval: asking only shows buttons, and a check only makes the agent look again later; whatever they lead to goes
 * through the gate as always.
 */

const clip = (text: unknown, max = 90) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, max).replace(/\s+\S*$/, '')}…`
}

/**
 * The routine a task conversation runs, when it is hers (she set it, accepted it, or asked an agent to schedule it in
 * her chat): its reminders are her alarms. One Faro scheduled on its own initiative (a proactive mandate, a suggestion,
 * one set from a routine's run or a pass) is not.
 */
/** Whether a delegated task this run works on belongs to Faro's unattended work (not a direct request of hers). */
export function delegatedUnattended(ctx: Pick<ToolContext, 'app'> & Partial<Pick<ToolContext, 'alone' | 'pass' | 'task'>>): boolean {
  if (ctx.alone || ctx.pass) return true
  if (!ctx.task) return false
  return !!ctx.app.agentTasks?.find(ctx.task.id)?.unattended
}

export function herRoutine(ctx: Pick<ToolContext, 'app' | 'conversationId'> & Partial<Pick<ToolContext, 'alone'>>): boolean {
  const db = ctx.app.db
  // The run working in this conversation names its routine exactly (also in her chat, or on a resumed round).
  const running = ctx.app.runtime?.routineIn?.(ctx.conversationId)
  if (running) return isHers(ctx.app.tasks.find(running))
  // Outside an active scheduled run: never fall back to unrelated tasks of a chat conversation, nor for non-routine
  // unattended work (e.g. a delegated resume alone:'more', vigía pass, finance, check).
  if (ctx.alone && ctx.alone !== 'routine') return false
  if (originOf(ctx) !== 'task') return false
  type Row = { created_by: 'user' | 'agent' | 'suggested'; mandate: string | null; own: number }
  let task = db.get<Row>('SELECT created_by, mandate, own FROM tasks WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 1', ctx.conversationId)
  if (!task) {
    // Its first run: the task learns its conversation when the run ends; the run's input names it.
    const m = db.get<{ content: string }>("SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' AND content LIKE '[Tarea programada «%' ORDER BY seq DESC LIMIT 1", ctx.conversationId)
    const title = m ? /^\[Tarea programada «(.+?)»\]/.exec(m.content)?.[1] : undefined
    if (title) task = db.get<Row>('SELECT created_by, mandate, own FROM tasks WHERE title = ? ORDER BY updated_at DESC LIMIT 1', title)
  }
  return !!task && isHers({ createdBy: task.created_by, mandate: task.mandate, own: !!task.own })
}

/**
 * Whether what this turn says to her is something she asked for, decided from where the turn runs (never from the
 * model's words): a turn of hers in her chat (her message, her answer to a card), a specialist working on her direct
 * delegated request (not unattended work), or the run of a reminder, routine or «avísame si…» of hers. Faro's own
 * initiative is not: a pass, a check, a follow-up it set itself, or unattended delegated work.
 */
export function herTurn(ctx: Pick<ToolContext, 'app' | 'conversationId' | 'depth'> & Partial<Pick<ToolContext, 'background' | 'pass' | 'alone' | 'task'>>): boolean {
  if (ctx.pass) return false
  if (ctx.task) return !delegatedUnattended(ctx)
  if (ctx.depth > 0) return false
  if (ctx.background || ctx.alone || ctx.app.runtime?.routineIn?.(ctx.conversationId)) return herRoutine(ctx)
  return originOf(ctx) === 'chat'
}

/** Where a call comes from: her chat, a scheduled task, or Faro's own background work. */
export function originOf(ctx: Pick<ToolContext, 'app' | 'conversationId'>): Origin {
  if (isBackgroundConversation(ctx.app.db, ctx.conversationId)) return 'background'
  try {
    const kind = ctx.app.conversations.get(ctx.conversationId).kind
    return kind === 'chat' ? 'chat' : kind === 'task' ? 'task' : 'background'
  } catch {
    return 'background'
  }
}

function incognito(ctx: Pick<ToolContext, 'app' | 'conversationId'>): boolean {
  try {
    return !!ctx.app.conversations.get(ctx.conversationId).incognito
  } catch {
    return false
  }
}

type AskArgs = {
  pregunta: string
  por_que?: string
  opciones: { etiqueta: string; entonces: string; rutina?: string }[]
  recomendada?: number
  caduca_en_horas?: number
  nivel?: 'ahora' | 'resumen'
  por_que_ahora?: string
  urgente_de_noche?: string
  asunto?: string
  rutina?: { titulo: string; instrucciones: string; hora?: string }
}

export const askPerson = defineTool<AskArgs>({
  name: 'ask_person',
  group: 'notify',
  description:
    'Pregúntale a tu persona algo que debe decidir, con 2–4 opciones para tocar (Faro añade «Más tarde»). ' +
    'La recomendada primero; siempre la acción segura de verdad; nunca un enlace de un correo o una web. Nunca pidas contraseñas, códigos ni la clave de la Mac. ' +
    'Después termina tu turno: su respuesta te llega en uno nuevo. Para proponerle una rutina (solo si te pidió lo mismo varios días a horas parecidas), rutina.',
  parameters: obj(
    {
      pregunta: str('En segunda persona, que se entienda sola (máx. 200 caracteres)'),
      por_que: str('Qué pasó y por qué preguntas, en una o dos frases'),
      opciones: {
        type: 'array',
        items: obj({ etiqueta: str('1–4 palabras (máx. 40 caracteres)'), entonces: str('Qué harás si la elige, con todo el contexto: es lo que recibirás'), rutina: str('Con rutina: qué programa si la toca', { enum: ROUTINE_CHOICES }) }, ['etiqueta', 'entonces']),
      },
      recomendada: num('1 = la primera', { minimum: 1, maximum: 4 }),
      caduca_en_horas: num('Cuándo deja de tener sentido, en horas', { minimum: 1, maximum: 168 }),
      nivel: str('resumen (por defecto) o ahora (avisa ya)', { enum: ['resumen', 'ahora'] }),
      por_que_ahora: str('Con ahora: por qué no puede esperar, en tus palabras (se guarda con el aviso)'),
      urgente_de_noche: str(
        'De noche (con ahora), solo si no puede esperar a que despierte (un intento bloqueado sí espera). dinero_movido: cargo de 100 o más no reconocido, con una opción que actúe ya.',
        { enum: [...NIGHT_REASONS] },
      ),
      asunto: str('Clave estable del asunto ("alerta-google"): reemplaza a su pregunta anterior'),
      rutina: obj({ titulo: str('Nombre corto'), instrucciones: str('Qué harás cada vez, con todo el contexto'), hora: str('HH:MM; sin ella, la elige Faro') }, ['titulo', 'instrucciones']),
    },
    ['pregunta', 'opciones'],
  ),
  describe: (a) => ({ tool: 'ask_person', category: 'notify', tier: 0, title: say('proactive.preguntarteClip', { clip: clip(a.pregunta) }), details: {} }),
  async run(a, ctx) {
    assertSafeAsk({ question: a.pregunta, why: a.por_que, options: a.opciones })
    if (incognito(ctx)) throw new ToolError('Esta conversación es de incógnito: pregúntale en el chat, con texto.')
    const app = ctx.app
    const origin = originOf(ctx)
    let chat: string
    try {
      const here = app.conversations.get(ctx.conversationId)
      chat = here.kind === 'chat' ? here.id : app.conversations.current(ctx.agent.id).id
    } catch {
      chat = app.conversations.current(ctx.agent.id).id
    }
    // She is looking at this chat right now: the card is enough. (Using Faro, not just the Mac.)
    const seen = lastPresence(app.db, new Date(Date.now() + 1), { inFaro: true })
    const foreground = origin === 'chat' && !ctx.background && !!seen && Date.now() - seen.getTime() < 10 * 60_000

    let routine
    if (a.rutina) {
      // The hour her card says is the one her tap schedules; without one, a little before she usually asks.
      const said = a.rutina.hora == null || a.rutina.hora === '' ? undefined : String(a.rutina.hora).trim().padStart(5, '0')
      if (said !== undefined && !validTime(said)) throw new ToolError('rutina.hora: HH:MM (24 h)')
      const candidate = checkRoutine(app, a.rutina)
      const title = clip(a.rutina.titulo, 80)
      routine = {
        signature: candidate.signature,
        title,
        time: said ?? candidate.time,
        instructions: `${String(a.rutina.instrucciones).trim()}\n\nCuando termines, envíale el resultado (notify_user, nivel ahora).`,
        proposalId: id('aut'),
      }
    }
    const made = createAsk(app, {
      agentId: ctx.agent.id,
      originConversationId: ctx.conversationId,
      conversationId: chat,
      question: a.pregunta,
      why: a.por_que,
      options: a.opciones,
      recommended: a.recomendada,
      expiresInHours: a.caduca_en_horas,
      nivel: a.nivel,
      porQueAhora: a.por_que_ahora,
      night: a.urgente_de_noche,
      asunto: a.asunto,
      tainted: ctx.tainted,
      origin,
      hers: herTurn(ctx),
      foreground,
      routine,
    })
    if (routine) recordProposal(app.db, { id: routine.proposalId, signature: routine.signature, title: routine.title, agentId: ctx.agent.id, askId: made.ask.id })
    // A sign-in or a charge may have been Faro itself: what its own records say it did on those sites, beside the question
    // (and, when it is from the time the question says, that it can withdraw it).
    // What the question says as it was kept (clipped), not what the model sent.
    const weighty = a.por_que_ahora === 'seguridad' || a.por_que_ahora === 'dinero' || !!weightOf(made.ask.question, made.ask.why, ...made.ask.options.map((o) => o.label))
    const mine = weighty && !routine ? ownActivity(app.db, `${made.ask.question}\n${made.ask.why}`, { agentId: ctx.agent.id }) : { line: '', dated: false }
    const hour = routine ? ` Si la acepta, Faro la programa a las ${routine.time}.` : ''
    const told = (content: string) => ({ content: `${content}${hour}${mine.line ? ` ${mine.line}${mine.dated ? ' Si fuiste tú, ask_resolve la retira.' : ''}` : ''}` })
    const labels = made.ask.options.map((o) => `«${o.label}»`).join(', ')
    if (made.delivered === 'chat') return told(`Pregunta en su pantalla (${made.ask.id}) con ${labels} y «Más tarde». Termina tu turno; su respuesta te llegará en un turno nuevo.`)
    if (made.delivered === 'ahora') return told(`Pregunta enviada ya a sus dispositivos (${made.ask.id}) con ${labels} y «Más tarde». Termina tu turno; su respuesta te llegará en un turno nuevo.`)
    // Held at night although it asked to wake her: the question did not bear it out (attention.ts nightJustified).
    if (made.nightHeld) return told(`Pregunta guardada para su despertar (${made.ask.id}), con sus botones en el aviso del resumen; no la desperté: ${made.nightHeld}. No la repitas. Su respuesta te llegará en un turno nuevo.`)
    const later = made.held === 'horas tranquilas' || made.held === 'ya hubo un aviso en la última hora' || made.held === 'presupuesto de hoy agotado' ? ' Sonará sola en cuanto se pueda; no la repitas.' : ''
    return told(`Pregunta guardada para su próximo resumen (${made.ask.id})${made.held ? `; no avisé ya: ${made.held}` : ''}.${later} Su respuesta te llegará en un turno nuevo.`)
  },
})

export const askResolve = defineTool<{ id: string; respuesta?: string; retirar?: boolean }>({
  name: 'ask_resolve',
  group: 'notify',
  description:
    'Cierra una pregunta tuya abierta: con respuesta (sus palabras) si te contestó escribiendo en vez de tocar un botón, y actúa según eso en este turno; o con retirar: true si ya no hace falta.',
  parameters: obj({ id: str('id de la pregunta (ask_…)'), respuesta: str('Lo que te respondió, con sus palabras'), retirar: bool('true para retirarla sin respuesta') }, ['id']),
  describe: (a) => ({ tool: 'ask_resolve', category: 'notify', tier: 0, title: a.retirar ? 'Retirar una pregunta' : 'Dar por respondida una pregunta', details: {} }),
  async run(a, ctx) {
    const ask = resolveAsk(ctx.app, String(a.id ?? ''), { text: a.respuesta, withdraw: a.retirar === true, agentId: ctx.agent.id })
    const g = ask.agentSuggestion
    // A proposed agent: what the card showed, so a «sí» in her words is acted on with exactly that.
    const proposal = g && ask.status !== 'withdrawn' ? ` Era la propuesta de crear a «${g.name}» (${g.tagline}); si dijo que sí, créalo con agent_create con estos datos: emblema ${g.glyph}; herramientas ${g.tools.join(', ')}; habilidades ${g.skills.join(', ')}; propósito: ${g.purpose}` : ''
    return { content: ask.status === 'withdrawn' ? `Retirada: «${ask.question}».` : `Cerrada con su respuesta: «${ask.answer?.label ?? ''}». Actúa según eso.${proposal}` }
  },
})

export const planCheckTool = defineTool<{
  cuando?: string
  en_minutos?: number
  motivo?: string
  que_mirar?: string
  privado?: boolean
  solo_a_esa_hora?: boolean
  fuente?: { tipo: string; id: string }
  revision?: string | number
  termina_cuando?: string
  cancelar?: string
}>({
  name: 'plan_check',
  group: 'tasks',
  description:
    'Apúntate cuándo volver a mirar algo y por qué, entre 15 minutos y 7 días, solo con un motivo concreto y nunca para un recordatorio que ella pidió (eso es task_schedule); al llegar recibirás que_mirar y motivo. ' +
    'Si sigues una cita del calendario de Faro, con fuente y revision lo mira en cuanto cambie, y la hora queda de recuperación.',
  parameters: obj({
    cuando: str('ISO 8601 con zona horaria'),
    en_minutos: num('O dentro de cuántos minutos (15–10080)', { minimum: 15, maximum: 10080 }),
    motivo: str('Por qué hace falta volver a mirarlo'),
    que_mirar: str('Qué mirarás exactamente, con el contexto necesario'),
    privado: bool('false si se lo vas a decir'),
    solo_a_esa_hora: bool('Si se pasa la hora (la Mac dormía), no mirarlo tarde'),
    fuente: obj(
      {
        tipo: str('calendar'),
        id: str('El id de lo que sigues (p. ej. el del evento)'),
      },
      ['tipo', 'id'],
    ),
    revision: str('La que ves ahora (número o id de versión): solo te despierta si cambia'),
    termina_cuando: str('Qué la daría por terminada, en tus palabras'),
    cancelar: str('id (chk_…) de una revisión tuya que ya no hace falta, sin más campos'),
  }),
  describe: (a) => ({
    tool: 'plan_check',
    category: 'tasks',
    tier: 0,
    title: a.cancelar ? 'Quitar una revisión apuntada' : `Apuntarse mirar: ${clip(a.que_mirar)}`,
    details: a.cancelar
      ? ({} as Record<string, string>)
      : { Motivo: String(a.motivo ?? ''), ...(a.fuente ? { Fuente: `${a.fuente.tipo}/${a.fuente.id}` } : {}), ...(a.termina_cuando ? { Termina: String(a.termina_cuando) } : {}) },
  }),
  async run(a, ctx) {
    if (a.cancelar) {
      const r = cancelCheck(ctx.app, ctx.agent.id, a.cancelar)
      // What it says carries what the chat it was planned in carried of her bank data (services/bank-context.ts).
      return { content: `Quitada: ya no miraré «${clip(r.what, 80)}».`, bank: Number(r.bank) || 0 }
    }
    if (incognito(ctx)) throw new ToolError('Esta conversación es de incógnito: tu persona pidió que no se guarde nada de ella. No te apuntes revisiones.')
    const { check, moved, nudged } = planCheck(ctx.app, {
      agentId: ctx.agent.id,
      conversationId: ctx.conversationId,
      when: a.cuando,
      inMinutes: a.en_minutos,
      reason: a.motivo,
      what: a.que_mirar,
      private: a.privado,
      strict: a.solo_a_esa_hora,
      tainted: ctx.tainted,
      source: a.fuente,
      revision: a.revision,
      doneWhen: a.termina_cuando,
    })
    const at = new Date(check.dueAt).toLocaleString(language().locale, { weekday: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    const follows = check.source ? ` Sigue ${check.source.kind}/${check.source.id}: me despierta si cambia; la hora (${at}) queda como recuperación.` : ''
    return { content: `${moved ? 'Movida' : 'Apuntada'} (${check.id}): miraré «${clip(check.what, 80)}» el ${at}${nudged ? ' (lo más pronto que se puede: dentro de 15 minutos)' : ''}.${follows}${check.doneWhen ? ` Terminado cuando: ${check.doneWhen}.` : ''}${check.private ? ' No hace falta que se lo digas.' : ''}` }
  },
})

