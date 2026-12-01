import { str, ToolError, type Tool, type ToolContext, type ToolResult } from './types.ts'
import { say, type Key } from '../i18n/index.ts'

/*
 * What a click, a key or a submit does on a page or in an app, as the agent declares it. The agent reads the
 * page and knows an email's subject («Pay: $20 for the concert») from a «Pay now» button; reading words off the element
 * did not. So for these actions the agent says what the step really does and what it is for, and the gate
 * applies the person's mode and rules (also written in the agent's prompt) to that.
 * Tools whose effect is exact keep their fixed classification: the terminal (shell_run), the vault
 * (browser_fill_login, payment_authorize + browser_fill_card), sending through an app (mail, iMessage), the
 * sensitive apps (Terminal, Mail, a browser…), a key combo that deletes, and System Settings' security panes.
 */

export const EFFECTS = ['navegar', 'escribir', 'buscar', 'entrar', 'organizar', 'enviar', 'borrar', 'pagar'] as const
export type Effect = (typeof EFFECTS)[number]

/**
 * What each effect is, told once in the prompt of the agents that act on pages or apps (agents/prompt.ts): the
 * parameter of each tool only points here, so ten tools do not carry the same paragraph.
 */
export const EFFECT_GUIDE =
  '- Cada clic, menú, Enter o atajo lleva `efecto`, lo que el paso hace de verdad: navegar (abrir o leer algo, ir a otra página, abrir un correo o un resultado, desplegar, cerrar un aviso), escribir (rellenar sin mandar nada; marcar una casilla también), buscar (lanzar una búsqueda), entrar (iniciar sesión con lo ya rellenado), organizar (carpetas, etiquetas, filtros, ajustes, mover, archivar o marcar: cambios en sus cosas que se pueden deshacer y no llegan a nadie), enviar (algo llega a otra persona o a un tercero: un mensaje, un correo, un formulario, una publicación, aceptar una invitación), borrar (elimina para siempre, cancela, da de baja), pagar (compra, cobra, reserva pagando, suscribe a algo de pago, dona o mueve dinero; también «Comprar ya», 1‑Clic, cambiar a un plan de pago o confirmar con una tarjeta guardada). Para ver el total lee la página: ese botón compra.'
const EFFECT_HELP = 'Lo que hace de verdad («Usar la web y el Mac»)'
const PURPOSE_HELP = 'Una frase para tu persona'

/** The two parameters every page or app action that can change something carries. */
export const effectParams = () => ({ efecto: str(EFFECT_HELP, { enum: [...EFFECTS] }), para_que: str(PURPOSE_HELP) })

/** The declared effect; without one (and no safe default), the step is refused with what to add. */
export function readEffect(v: unknown, fallback?: Effect): Effect {
  if (typeof v === 'string' && (EFFECTS as readonly string[]).includes(v)) return v as Effect
  if (fallback) return fallback
  throw new ToolError(`Falta «efecto»: di qué hace de verdad este paso (${EFFECTS.join(', ')}) y «para_que» en una frase.`)
}

/** The card's title: the agent's own sentence, or what the step mechanically is. */
export function readPurpose(v: unknown, fallback: string): string {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  return (s || fallback).slice(0, 140)
}

/** How the gate weighs a declared effect, and the «Efecto» line the card shows (`effectNote`, in her language). */
export const EFFECT_WEIGHT: Record<Effect, { tier: 1 | 2 | 3; note?: Key; rank: number }> = {
  navegar: { tier: 1, rank: 0 },
  escribir: { tier: 1, rank: 0 },
  buscar: { tier: 1, rank: 0 },
  entrar: { tier: 1, rank: 0 },
  organizar: { tier: 1, rank: 0 },
  enviar: { tier: 2, note: 'browserTools.efectoEnviar', rank: 1 },
  borrar: { tier: 2, note: 'browserTools.efectoBorrar', rank: 2 },
  pagar: { tier: 3, note: 'browserTools.efectoPagar', rank: 3 },
}

/** The «Efecto» line of a request's details, as she reads it. */
export function effectNote(effect: Effect): string | undefined {
  const key = EFFECT_WEIGHT[effect].note
  return key ? say(key) : undefined
}

const retryWrapped = new WeakSet<Tool<any>>()

/**
 * A fact for the model, never an order: a call to this tool failed earlier in this turn and this one, which changes
 * something, went through. What to check, and whether to, is the model's to judge.
 */
const RETRY_NOTE = '(Una llamada anterior de esta herramienta falló en este turno.)'

/**
 * Whether the newest result of this tool since her last message is a failure, read from the conversation itself:
 * an error, or a step left unconfirmed. A step that never ran (a rule blocked it, or it was held back because she
 * wrote) is not one. Nothing is kept in memory.
 */
function failedEarlierThisTurn(ctx: Partial<ToolContext> | null | undefined, toolName: string): boolean {
  const db = ctx?.app?.db
  const conversationId = ctx?.conversationId
  if (!db || !conversationId) return false
  try {
    const rows = db.all<{ role: string; hidden: number; tool_name: string | null; content: string; meta: string | null }>(
      'SELECT role, hidden, tool_name, content, meta FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 60',
      conversationId,
    )
    for (const r of rows) {
      if (r.role === 'user' && !r.hidden) break
      if (r.role !== 'tool' || r.tool_name !== toolName) continue
      return /^Error\b/.test(r.content) || /"outcome":"unverified"/.test(r.meta ?? '')
    }
  } catch {}
  return false
}

/**
 * A call that changes something (tier 1 or more, as its own description says) and goes through after an earlier call
 * of the same tool failed in this turn carries that fact at the end of its result. It does not block, and the prompt
 * does not grow.
 */
export function withRetryVerification<A>(tool: Tool<A>): Tool<A> {
  if (retryWrapped.has(tool)) return tool
  const wrapped: Tool<A> = {
    ...tool,
    async run(args, ctx): Promise<ToolResult> {
      const res = await tool.run(args, ctx)
      if (!res || (ctx?.action?.tier ?? 0) < 1 || res.outcome === 'blocked' || res.outcome === 'unverified') return res
      if (typeof res.content !== 'string' || /^Error\b/.test(res.content) || res.content.includes(RETRY_NOTE)) return res
      return failedEarlierThisTurn(ctx, tool.name) ? { ...res, content: `${res.content}\n${RETRY_NOTE}` } : res
    },
  }
  retryWrapped.add(wrapped)
  return wrapped
}
