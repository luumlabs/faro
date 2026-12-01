import { authenticationSafeMessages, withoutAuthenticationAnswers } from '../memory/authentication.ts'
import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import type { ChatMessage, ModelInfo, ReasoningLevel, ToolCall, ToolSpec, Usage } from '../providers/types.ts'
import { maxCost } from '../providers/prices.ts'
import { cosine } from '../memory/embeddings.ts'
import { containedIn, detectSecret, normalize, terms } from '../memory/memory.ts'
import { decideScope, sensitiveCategory } from '../memory/sensitive.ts'
import { bankCarried } from '../services/bank-context.ts'
import { BudgetError } from '../services/budget.ts'
import { log } from '../util.ts'
import { credentialIn, lineTopic } from './guard.ts'
import { applyOperations, type WriteContext } from './manage.ts'
import { onlySkillTools } from './prompts.ts'
import { listText, viewSkill } from './tools.ts'

/*
 * The «copy» that reviews and curates skills, after Hermes Agent's background review fork (agent/background_review.py,
 * MIT, © 2025 Nous Research): the same model, a few iterations, only the three skill tools, run directly (no Runtime,
 * no gate, no conversation, no bus events: she never sees it). The assistant messages are kept exactly as they came
 * (with their meta: Anthropic's signed thinking blocks), so each call reuses the provider's cache. It stops on her caps
 * with room to spare and never notifies.
 *
 * The review may also keep one datum the procedure needs with the agent's own memory_remember — only what she said in
 * this conversation, in her words, never a delicate topic — through the same validated path the reflection uses. The
 * curator never touches memory.
 */

export interface LoopResult {
  iterations: number
  created: string[]
  patched: string[]
  archived: string[]
  refused: number
  /** The code of each refusal: counted in the diagnostics, never the datum. */
  codes: string[]
  /** Data the review kept in memory. */
  remembered: number
  completed: boolean
  failure?: 'aborted' | 'invalid' | 'provider' | 'budget' | 'iterations' | 'tokens'
}

/** Hermes `_review_input_token_budget`: 75 % of the context, at most 600 000; 120 000 when unknown. */
export function maxInputTokens(info: Pick<ModelInfo, 'context'> | undefined): number {
  return info?.context ? Math.min(600_000, Math.floor(info.context * 0.75)) : 120_000
}

const SKILL_NAMES = new Set(['skills_list', 'skill_view', 'skill_manage'])
/** At most this many data kept in memory per review. */
const REMEMBER_MAX = 3

export async function runSkillLoop(
  app: App,
  o: {
    agent: Agent
    system: string
    tools: ToolSpec[]
    messages: ChatMessage[]
    reasoning: ReasoningLevel
    maxIterations: number
    maxInputTokens: number
    cacheKey: string
    signal: AbortSignal
    write: Omit<WriteContext, 'app'> & { valid: () => boolean }
  },
): Promise<LoopResult> {
  const { agent, signal, write } = o
  const r: LoopResult = { iterations: 0, created: [], patched: [], archived: [], refused: 0, codes: [], remembered: 0, completed: false }
  const end = (failure?: LoopResult['failure']) => {
    r.completed = !failure
    if (failure) r.failure = failure
    return r
  }
  let used = 0
  // Whether this agent keeps memories at all (the review may then keep a datum a procedure needs).
  const canRemember = o.tools.some((t) => t.name === 'memory_remember')
  const conversationActive = () => write.actor === 'review' && !!write.conversationId && app.runtime.isRunning(write.conversationId)
  for (let i = 0; i < o.maxIterations; i++) {
    if (signal.aborted || conversationActive()) return end('aborted')
    if (!write.valid()) return end('invalid')
    if (used >= o.maxInputTokens) return end('tokens')
    const isCurator = write.actor === 'curator'
    if (isCurator && app.providers.backgroundUseBlocked(agent.provider)) return end('provider')
    const req = { model: agent.model, system: withoutAuthenticationAnswers(o.system), messages: authenticationSafeMessages(o.messages), tools: o.tools, reasoning: o.reasoning, cacheKey: o.cacheKey, userId: app.installId, agentId: agent.id, purpose: 'skills' as const, ...(isCurator ? { background: true } : {}), signal }
    // Her caps, with half of each left for her own work, and never a notice (services/budget.ts roomFor).
    const price = await app.providers.price(agent.provider, agent.model)
    if (!app.providers.budget.roomFor({ agentId: agent.id, price, estimateUsd: price ? maxCost(agent.provider, req, price) : 0 })) return end('budget')
    let done: { message: ChatMessage; usage: Usage } | undefined
    try {
      const cfg = await app.providers.config(agent.provider)
      for await (const ev of app.providers.get(agent.provider).chat(req, cfg)) if (ev.type === 'done') done = ev
    } catch (e: any) {
      if (signal.aborted || conversationActive()) return end('aborted')
      if (e instanceof BudgetError) return end('budget')
      log.warn(`skills ${o.cacheKey}: model call failed:`, String(e?.message ?? e).slice(0, 200))
      return end('provider')
    }
    if (signal.aborted || conversationActive()) return end('aborted')
    if (!write.valid()) return end('invalid')
    if (!done) return end('provider')
    r.iterations++
    const message = done.message
    o.messages.push({ role: 'assistant', content: message.content, reasoning: message.reasoning, toolCalls: message.toolCalls, meta: message.meta })
    used += done.usage.input || 0
    if (!message.toolCalls?.length) return end()
    for (const call of message.toolCalls) {
      if (signal.aborted || conversationActive()) return end('aborted')
      if (!write.valid()) return end('invalid')
      o.messages.push({ role: 'tool', content: await execute(app, call, write, r, canRemember), toolCallId: call.id, toolName: call.name })
    }
  }
  // Reading, or even making one useful edit, does not finish the remaining review.
  return end('iterations')
}

/** One call inside the copy: only the three skill tools (and, in a review, memory_remember), run directly with the copy's actor. */
async function execute(app: App, call: ToolCall, write: Omit<WriteContext, 'app'> & { valid: () => boolean }, r: LoopResult, canRemember = true): Promise<string> {
  const review = write.actor === 'review'
  if (!SKILL_NAMES.has(call.name) && !(review && call.name === 'memory_remember')) return onlySkillTools(String(call.name).replace(/[^a-z0-9_]/gi, '').slice(0, 40) || 'esa herramienta')
  let args: any
  try {
    args = call.arguments?.trim() ? JSON.parse(call.arguments) : {}
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error()
  } catch {
    return 'Los argumentos no son un objeto JSON válido. Vuelve a intentarlo.'
  }
  if (call.name === 'memory_remember') return remember(app, write, args, r)
  if (call.name === 'skills_list') return listText(app, write.agent, args.category, args.state, args.query, bankCarried(app.db, write.conversationId))
  if (call.name === 'skill_view') {
    // The review may load a sensitive skill only in clean mode; the curator has no untrusted content in its context.
    const clean = write.actor === 'curator' ? true : write.clean
    return viewSkill({ app, agent: write.agent, conversationId: write.conversationId, name: args.name, filePath: args.file_path, mode: 'loop', clean, readMarks: write.readMarks, archived: args.archived, history: args.history, eventId: args.event_id })
  }
  // The same class in other words: checked by meaning before the batch, which itself stays synchronous.
  if (write.actor !== 'curator' && !bankCarried(app.db, write.conversationId)) {
    write.warned ??= new Set()
    write.twins = await app.skills.vectors.twins(write.agent, args.operations, write.warned).catch(() => undefined)
  }
  if ((review && write.conversationId && app.runtime.isRunning(write.conversationId)) || !write.valid()) return 'No se aplicó nada: esta revisión ya no vale.'
  const done = applyOperations({ ...write, app }, args.operations)
  if (!done.ok) {
    r.refused++
    r.codes.push(done.code ?? 'invalid')
  }
  for (const n of done.created) if (!r.created.includes(n)) r.created.push(n)
  for (const n of done.patched) if (!r.patched.includes(n) && !r.created.includes(n)) r.patched.push(n)
  for (const n of done.archived) if (!r.archived.includes(n)) r.archived.push(n)
  if (done.ok && review) return done.text + (await dataCheck(app, write, args.operations, canRemember))
  return done.text
}

// ── «## Datos que necesita» ────────────────────────────────────────────────────────────────────────────────────

const DATA_HEADING = /^##\s+datos que necesita\b/i

/**
 * The data a SKILL.md says to look up in memory: one per bullet that points at it (memory_search, «en la memoria»),
 * the query in quotes after memory_search, else the bullet's label. A bullet that says she gives it each time is not
 * a lookup.
 */
export function neededData(content: string): string[] {
  return neededDataItems(content).map((d) => d.query)
}

/** The same, with each bullet's label («Ciudad donde quiere ir al cine»): what the datum is, for matching by meaning. */
export function neededDataItems(content: string): { query: string; label: string }[] {
  const out: { query: string; label: string }[] = []
  let inside = false
  for (const line of content.split('\n')) {
    if (/^#{1,2}\s/.test(line)) {
      inside = DATA_HEADING.test(line)
      continue
    }
    if (!inside || !/^\s*[-*]\s+\S/.test(line) || !/memory_search|en (?:la|tu|sus) memoria|en tus recuerdos/i.test(line)) continue
    const quoted = line.match(/memory_search\s*\(?\s*[«"“']([^»"”']{3,80})[»"”']/i)?.[1]
    const label = line.replace(/^\s*[-*]\s+/, '').split(/[:—(]/)[0]!.trim()
    const q = (quoted ?? label).trim()
    if (q.length >= 3 && !out.some((d) => d.query === q.slice(0, 80))) out.push({ query: q.slice(0, 80), label: (label || q).slice(0, 120) })
  }
  return out.slice(0, 6)
}

/**
 * A memory holds a datum by meaning, not by containing the label's word (found in a review: «ciudad» reported missing
 * while memory held «Suele ir al cine en Valencia»). With the memory's embedder (the one skills use, similar.ts),
 * measured with the real bge-m3 (2026-11-03): the memory that answers scores 0,64–0,72 against the datum's label,
 * unrelated ones up to 0,62 — so a match needs ≥ 0,60 and a value of hers in the memory (a name, a number, a web:
 * «Valencia», «46001»), which «Le gusta ver películas en versión original» does not have. Without an embedder, words
 * only (as before).
 */
export const DATA_COSINE = 0.6

async function holdsDatum(app: App, agentId: string, datum: { query: string; label: string }, conversationId?: string | null, bank = 0): Promise<boolean> {
  // The datum's words are the skill's: they stay on the Mac when it, or the conversation, carries her bank data.
  const remote = !bankCarried(app.db, conversationId) && !bank
  const found = await app.memory.find(`${datum.label} ${datum.query}`, agentId, 8, undefined, { remote }).catch(() => [])
  if (!found.length) return false
  const wanted = [terms(datum.query), terms(datum.label)].filter((t) => t.length)
  if (found.some((m) => wanted.some((w) => containedIn(w, terms(m.content)) >= 0.5))) return true
  if (!remote) return false
  const candidates = found.filter((m) => !(m.bank > 0) && distinctive(m.content).length)
  if (!candidates.length) return false
  const v = await app.skills.vectors.vectors(agentId, [datum.label, ...candidates.map((m) => m.content)]).catch(() => undefined)
  if (!v) return false
  return candidates.some((_, i) => cosine(v[0]!, v[i + 1]!) >= DATA_COSINE)
}

/**
 * After a review writes a SKILL.md with «## Datos que necesita»: which of those data are not in this agent's memory
 * (by meaning: holdsDatum). The review then keeps one she said here (memory_remember, allowed in a review) or leaves
 * the step asking her once.
 */
async function dataCheck(app: App, write: Omit<WriteContext, 'app'>, operations: unknown, canRemember = true): Promise<string> {
  if (!Array.isArray(operations)) return ''
  const missing: string[] = []
  for (const op of operations as any[]) {
    if (op?.file_path || (op?.action !== 'create' && op?.action !== 'patch')) continue
    const skill = app.skills.store.live(write.agent.id, String(op.name ?? '').trim())
    if (!skill) continue
    for (const d of neededDataItems(skill.content)) if (!(await holdsDatum(app, write.agent.id, d, write.conversationId, skill.bank))) missing.push(d.label || d.query)
  }
  if (!missing.length) return ''
  const list = [...new Set(missing)].map((m) => `«${m}»`).join(', ')
  if (!canRemember) return `\nFalta una cosa. En tus recuerdos no encuentro: ${list}. Deja en el paso que lo necesite «si no está en la memoria, pregúntaselo una vez antes de empezar».`
  return `\nFalta una cosa. En tus recuerdos no encuentro: ${list}. Si tu persona lo dio en esta conversación —aunque fuera de pasada, al pedir la tarea: la ciudad desde la que pidió volar, la tienda que nombró—, guárdalo AHORA con memory_remember (en esta revisión sí puedes usarla, solo para esto) como un hecho tal cual lo dijo, sin generalizar («Ha pedido vuelos saliendo de Barcelona», «Hace la compra en compra.ejemplo.es»). Así la próxima vez no tendrá que repetirlo. Si no lo dio, deja en el paso que lo necesite «si no está en la memoria, pregúntaselo una vez antes de empezar».`
}

/** Values that make a datum hers: numbers, web addresses, names written with a capital in the middle of a sentence. */
function distinctive(content: string): string[] {
  const words = content.split(/\s+/).slice(1)
  const out = new Set<string>()
  for (const w of content.match(/\b[\p{L}\p{N}.-]*\d[\p{L}\p{N}.-]*\b|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/giu) ?? []) out.add(normalize(w))
  for (const w of words) if (/^\p{Lu}\p{Ll}+/u.test(w)) out.add(normalize(w))
  return [...out].filter(Boolean)
}

/**
 * memory_remember inside a review: one datum the procedure needs, only if she said it in this conversation —
 * its distinctive values (a number, a web, a name) all in her words and most of its words too — never a delicate
 * topic or a secret. Who knows it is decided in code (decideScope), as for any memory; the evidence is her message.
 */
async function remember(app: App, write: Omit<WriteContext, 'app'> & { valid: () => boolean }, args: any, r: LoopResult): Promise<string> {
  const content = String(args.content ?? '').replace(/\s+/g, ' ').trim()
  if (r.remembered >= REMEMBER_MAX) return 'Ya guardaste bastante en esta revisión: lo demás lo aprenderá la memoria por su cuenta.'
  if (content.length < 8 || content.length > 240) return 'El recuerdo es una frase breve en tercera persona («Hace la compra en compra.ejemplo.es»).'
  if (detectSecret(content) || credentialIn(content)) return 'Eso parece una contraseña o un código: no se guarda.'
  if (sensitiveCategory(content) || lineTopic(content)) return 'Eso es un tema delicado: no se guarda desde aquí (de eso se ocupa la memoria al reflexionar).'
  const her = write.evidence?.her ?? []
  const said = her.map((m) => m.text).join('\n')
  const saidNorm = ` ${normalize(said)} `
  // Its values (a name, a number, a web) come from her words; without values, most of its words do.
  const values = distinctive(content)
  const grounded = values.length ? values.every((w) => saidNorm.includes(` ${w} `) || saidNorm.includes(w)) : containedIn(terms(content), terms(said)) >= 0.5
  if (!her.length || !grounded) return 'Desde la revisión solo se guarda lo que tu persona dijo con sus palabras en esta conversación. Eso no sale de lo que dijo: no se guarda.'
  const known = await app.memory.find(content, write.agent.id, 5, undefined, { remote: !bankCarried(app.db, write.conversationId) }).catch(() => [])
  if (known.some((m) => containedIn(terms(content), terms(m.content)) >= 0.75)) return 'Eso ya lo tienes en tus recuerdos.'
  const kind = ['preference', 'place', 'routine', 'fact', 'work', 'instruction'].includes(String(args.kind)) ? String(args.kind) : 'preference'
  const scope = decideScope({ content, kind, agent: write.agent, onlyMe: !!args.only_me })
  if (scope.sensitive) return 'Eso es un tema delicado: no se guarda desde aquí.'
  if (!write.valid()) return 'No se guardó: esta revisión ya no vale.'
  const source = her.find((m) => containedIn(distinctive(content).length ? distinctive(content) : terms(content), terms(m.text)) >= 0.5) ?? her.at(-1)!
  try {
    app.memory.remember({
      content,
      kind,
      importance: 3,
      agentId: scope.agentId,
      visibility: null,
      learnedBy: write.agent.id,
      source: write.conversationId ?? undefined,
      origin: 'stated',
      evidence: source.text.trim().slice(0, 240),
    })
  } catch (e: any) {
    return `No se guardó: ${String(e?.message ?? e).slice(0, 120)}`
  }
  r.remembered++
  return 'Guardado en tus recuerdos. En la habilidad, el paso dice «búscalo en la memoria».'
}
