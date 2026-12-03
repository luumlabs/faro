import type { App } from '../app.ts'
import { bankCarried } from '../services/bank-context.ts'
import { codeWaiting } from '../services/codes.ts'
import { staysOnMac } from '../services/side-providers.ts'
import { log, parseJson, truncate } from '../util.ts'
import { herWord } from '../../../shared/her-words.ts'
import type { BranchInfo } from './branches.ts'
import { cosine, type Embedder } from './embeddings.ts'
import { reciprocalRankFusion } from './graph-rank.ts'
import { normalize, terms } from './memory.ts'
import { parseJsonLoose } from './reflect.ts'
import { agreesWithEarlier, checkTopic, DISMISSED_TOPIC, type EarlierTopicTurns, NEUTRAL_TURN, neutralTurn, NEW_TOPIC, recentObservations, safeTopicText, settledUser, settledReply, topicWords } from './branch-evidence.ts'

export type RouteAction = 'stay' | 'switch' | 'fork' | 'bridge'

export interface RouteDecision {
  action: RouteAction
  branchId: string
  bridgeIds: string[]
  title?: string
  reason: string
  /** Local evidence for a later turn, persisted only if this send is accepted. */
  hint?: string
  earlier?: EarlierTopicTurns
  tier: 'inertia' | 'hybrid' | 'llm' | 'explicit'
}

export interface RouteOptions {
  /** Force a clean new topic branch from the Trunk. */
  fresh?: boolean
  /** Explicitly pin routing to a specific branch (e.g., incognito or user-focused branch). */
  pinnedBranchId?: string
  /** The branch currently open on the caller's screen (prevents multi-device / async PATCH drift). */
  currentBranchId?: string
  /** Optional override to skip the micro-LLM tie-breaker (useful for deterministic tests). */
  useModel?: boolean
  /**
   * Written in the trunk, which shows every branch: a branch that waits for her is where her words are weighed first
   * (trunkContext), never where they are kept whatever they say.
   */
  fromTrunk?: boolean
  /** Current timestamp override for deterministic time-inertia testing. */
  nowMs?: number
}

const REFOCUS = /^(?:(?:no|perdon|sorry)[,;:.\s]+)?(?:me (?:refiero|referia) (?:a|al)|hablaba (?:de|del)|volvamos (?:a|al)|retomemos|lo (?:de|del)|queria decir|estoy hablando (?:de|del)|i meant|i mean|back to|let.s return to)\s+/i

// Keep punctuation for negation: «no me refiero» rejects a topic; «no, me refiero» names one.
export function correctedTopic(text: string): string | null | undefined {
  const folded = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'")
  if (/^(?:no\s+(?:me (?:refiero|referia)|hablaba)|i (?:do not|don't|did not|didn't) mean)\b/.test(folded)) {
    const alternative = folded.match(/(?:\bsino\s+(?:a(?:l| la)?\s+)?|[,;]\s*(?:me (?:refiero|referia) (?:a|al)|(?:but )?i (?:mean|meant))\s+)(.+)$/)
    return alternative ? normalize(alternative[1]!) : null
  }
  const normalized = normalize(text)
  if (!REFOCUS.test(normalized)) return
  const topic = normalized.replace(REFOCUS, '')
  return topic.split(/\b(?:no (?:al|a la|a los|a las|el|la|los|las|del|de la)|not (?:the|that|for))\b/)[0]!.trim()
}

const DIGRESSION = /\b(?:solo (?:era|es|fue) (?:un ejemplo|una comparacion)|(?:era|es) solo (?:un ejemplo|una comparacion)|sin cambiar de tema|no cambiemos de tema|just an example|only an example|stay on (?:this|the) topic|never mind)\b/

const INERTIA_MS = 20 * 60_000
const SOFT_INERTIA_MS = 45 * 60_000
const RECENCY_BRIDGE_MS = 30 * 60_000

const EXPLICIT_FRESH_RE = /^(?:tema nuevo|nuevo tema|hilo limpio|cambia(?:mos)? de tema|otra cosa aparte|new topic|fresh thread)\b[:\s-]*/i

/** Natural Spanish & English continuative/operational follow-ups that belong to the current task. */
const CONTINUATIVE_RE =
  /^(?:si|sí|ok|okay|vale|dale|hazlo|haz|perfecto|genial|gracias|exacto|sigue|continua|continúa|a ver|ver|pon|ponle|usa|abre|mira|prueba|intenta|ensename|enséñame|ensenamela|enséñamela|muestrame|muéstrame|toca|dime|espera|no tengo|no funciona|no sale|no carga|no veo|no aparece|no puedo|no no|que paso|qué pasó|por que|por qué|como|cómo|primero|entonces|ahora|mejor|y\s|pero\s|tambien|también|cambia|cambialo|cámbialo|mejoralo|mejóralo|otra vez|revisa|ese|esa|eso|esto|aqui|aquí|ahí|ahi|alla|allá|yes|sure|go ahead|do it|continue|thanks|fix it|try|use|open|show me|put|check|wait|what happened|why|how|now|still|nope|no wait)\b/i

const ROUTER_PROMPT = `Eres el enrutador de árbol conversacional de Faro.
Decide en qué rama debe vivir el mensaje nuevo de la persona para mantener cada tema coherente y sin perder el hilo.

Reglas críticas:
- Si el mensaje reciente continúa la misma conversación mediante una corrección, queja, instrucción operativa («usa el navegador de mi mac», «pon mi número», «enséñame», «hazlo tú») o aclaración sobre lo último que dijo Faro en la rama activa, elige SIEMPRE "stay".
- Una corrección explícita («me refiero al huerto») cambia la referencia aunque la otra rama sea reciente. Compara el tema nombrado con las candidatas antes de elegir.
- Solo elige "switch" si el mensaje retoma claramente otro tema existente distinto.
- Solo elige "fork" si el mensaje abre un tema nuevo, sustancial y claramente independiente del actual (title corto ≤ 5 palabras).
- Elige "bridge" si trabaja en una rama primaria pero combina información de 1 o 2 ramas adicionales.

Una mención de paso no basta para cambiar o abrir rama. Si hay una pista anterior, comprueba si el mensaje nuevo aporta evidencia independiente sobre el mismo tema. Un «sí» o una repetición no son evidencia. Indica confirmsEarlier solo si has comprobado esa relación.

Responde SOLO con JSON válido:
{"action":"stay|switch|fork|bridge","branchId":"...","bridgeIds":[],"title":"...","reason":"breve","confirmsEarlier":false}`

/** A title kept to `max` characters on a word boundary, ending in «…» when cut: never a log's «[N caracteres más]». */
export function clipTitle(text: string, max = 54): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max)
  return `${(cut.replace(/\s+\S*$/, '') || cut).replace(/[\s,;:.¿?¡!-]+$/, '')}…`
}

/** Derive a clean short branch title from the user's opening message. */
export function deriveBranchTitle(text: string): string {
  const clean = text.replace(EXPLICIT_FRESH_RE, '').replace(/^(?:(?:no[, ]+)?me refiero (?:al?|a la)|(?:oye[, ]+)?(?:ahora )?(?:necesito|quiero|quería)|i (?:mean|want|need))\s+/i, '').replace(/\s+/g, ' ').trim()
  if (!clean) return 'Nuevo tema'
  const words = clean.split(' ').slice(0, 6).join(' ')
  return clipTitle(words.charAt(0).toUpperCase() + words.slice(1))
}

/** How long a send waits for the topic classifier, all of it (the provider's model list included). */
const ROUTER_DEADLINE_MS = 3500

/**
 * 3-Tier Hybrid Branch Router:
 *   Tier 0 — Explicit / Fresh Empty Branch / Pending Interaction / Conversational Inertia (0 ms, 0 tokens)
 *   Tier 1 — Hybrid Lexical (user + assistant context) + Semantic Vector + Recency RRF (~5 ms)
 *   Tier 2 — Compact Micro-LLM tie-breaker (only on genuine ambiguity, with recency & last assistant reply)
 */
export class BranchRouter {
  private app: App

  constructor(app: App) {
    this.app = app
  }

  async route(agentId: string, text: string, opts: RouteOptions = {}): Promise<RouteDecision> {
    const branches = this.app.branches
    const trunkId = branches.ensureTrunk(agentId)
    const nowMs = opts.nowMs ?? Date.now()
    // Branches nobody wrote in for a long while sleep before this message is weighed (memory/branches.ts sleepIdle).
    branches.sleepIdle(agentId, nowMs)
    const cleanText = text.trim()
    const normText = normalize(cleanText)
    const correction = correctedTopic(cleanText)
    const refocused = typeof correction === 'string' && correction.length > 0

    // Tier 0a: Explicit pin (e.g., user focused a branch or incognito chat)
    if (opts.pinnedBranchId) {
      const pinned = branches.getBranch(opts.pinnedBranchId)
      if (pinned) {
        if (!pinned.incognito) {
          branches.setActiveBranch(pinned.id)
          if (pinned.messageCount === 0 && (!pinned.title || pinned.title === 'Nuevo tema')) {
            branches.updateBranch(pinned.id, { title: deriveBranchTitle(cleanText), titleBy: 'words' })
          }
        }
        return { action: 'stay', branchId: pinned.id, bridgeIds: [], reason: 'pinned', tier: 'explicit' }
      }
    }

    // Resolve the branch the user is actually looking at (`currentBranchId`), else persisted `activeBranchId`.
    let activeId = branches.activeBranchId(agentId)
    if (opts.currentBranchId) {
      const cur = branches.getBranch(opts.currentBranchId)
      if (cur && !cur.incognito && cur.status !== 'archived') activeId = cur.id
    }

    // Tier 0b: Explicit fresh topic request
    if (opts.fresh || EXPLICIT_FRESH_RE.test(cleanText)) {
      const title = deriveBranchTitle(cleanText)
      const forked = branches.forkBranch(agentId, { title, parentId: trunkId, titleBy: 'words' })
      return { action: 'fork', branchId: forked.id, bridgeIds: [], title: forked.title, reason: 'explicit-fresh', tier: 'explicit' }
    }

    const qTerms = terms(correction || cleanText)
    // What the message is about: «quiero» or «busca» in two requests never make them one topic.
    const topic = topicWords(correction || cleanText)
    const all = branches.listBranches(agentId, { limit: 40, currentId: activeId, titleTerms: topic })
    const active = all.find((b) => b.id === activeId) ?? all.find((b) => b.id === trunkId) ?? all[0]
    if (!active) {
      return { action: 'stay', branchId: trunkId, bridgeIds: [], reason: 'trunk-default', tier: 'inertia' }
    }

    // Pending interactive replies belong to their original conversation on every device. From the trunk the waiting
    // branch is only where her words are weighed first: «Volvamos al huerto» still goes to the garden.
    if (!opts.fromTrunk && this.hasPendingInteraction(active.id)) {
      branches.setActiveBranch(active.id)
      return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'active-interaction-guard', tier: 'inertia' }
    }

    if (correction === null) {
      return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'topic-rejected', tier: 'explicit', hint: DISMISSED_TOPIC }
    }
    if (!refocused && DIGRESSION.test(normText)) {
      return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'digression', tier: 'explicit', hint: DISMISSED_TOPIC }
    }
    // A named topic is stronger evidence than a passing mention in the current chat.
    const named = all.filter(branch => {
      if (!branch.title) return false
      if (normalize(branch.title) === normText) return true
      if (!refocused || !qTerms.length) return false
      const titleWords = new Set(terms(branch.title))
      return qTerms.every(word => titleWords.has(word))
    })
    if (refocused && named.length === 1) {
      const target = named[0]!
      branches.setActiveBranch(target.id)
      return { action: target.id === active.id ? 'stay' : 'switch', branchId: target.id, bridgeIds: [], reason: 'named-topic', tier: 'explicit' }
    }

    // Tier 0d: Freshly opened empty branch ("Nuevo tema") — ALWAYS stay here and title it instead of abandoning it!
    if (active.messageCount === 0 && !refocused && (active.role !== 'trunk' || !all.some(b => b.id !== active.id && b.messageCount > 0))) {
      branches.setActiveBranch(active.id)
      if (active.role !== 'trunk' && (!active.title || active.title === 'Nuevo tema') && cleanText) {
        branches.updateBranch(active.id, { title: deriveBranchTitle(cleanText), titleBy: 'words' })
      }
      return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'first-message', tier: 'inertia' }
    }

    const elapsedMs = Math.max(0, nowMs - Date.parse(active.lastRoutedAt || active.updatedAt || new Date(nowMs).toISOString()))
    const isShortContinuative =
      (cleanText.length <= 60 && qTerms.length <= 4 && CONTINUATIVE_RE.test(normText)) ||
      (cleanText.length <= 55 && qTerms.length <= 3)

    // Brief follow-ups inherit their topic while an outstanding clue may be checked against the next real turn.
    const queryWords = new Set(topic)
    const observations = recentObservations(this.app, active.id, nowMs)
    if (observations.length && neutralTurn(cleanText)) {
      return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'neutral-follow-up', tier: 'inertia', hint: NEUTRAL_TURN }
    }
    const namesAnother = all.some(b => b.id !== active.id && terms(b.title).some(word => queryWords.has(word)))
    if (!observations.length && !refocused && !namesAnother && elapsedMs <= INERTIA_MS && isShortContinuative) {
      branches.setActiveBranch(active.id)
      return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'short-continuative-inertia', tier: 'inertia' }
    }

    // Tier 1: Hybrid Lexical (user + assistant context) + Semantic Vector + Recency scoring. A sleeping branch is
    // weighed only when her words name it (a word of its title): words that merely happen to match an old topic do not
    // take her back there.
    const populated = all.filter((b) => (b.messageCount > 0 || b.topicSummary) && (b.status !== 'dormant' || b.id === active.id || terms(b.title).some((w) => queryWords.has(w))))
    const allowRemoteRouting =
      !this.app.runtime.isPaused() && safeTopicText(cleanText) &&
      !active.incognito &&
      bankCarried(this.app.db, active.id) === 0 &&
      !staysOnMac(this.app, { agentId, conversationId: active.id })
    let embedder: Embedder | undefined
    let qVec: Float32Array | undefined
    let vecMap = new Map<string, Float32Array>()
    if (allowRemoteRouting) {
      try {
        embedder = await this.app.memoryEmbedder()
        if (embedder && qTerms.length >= 2) {
          const [v] = await embedder.embed([cleanText], { timeoutMs: 800, attempts: 1 })
          qVec = v
          vecMap = branches.branchVectors(agentId, embedder.model)
        }
      } catch {
        // Fall back cleanly to lexical + recency
      }
    }

    const metrics = populated.map((b) => {
      // The provisional exchange must not become proof that the old branch already owns the new topic.
      const before = b.id === active.id ? observations.at(-1)?.seq : undefined
      const recentContext = this.recentBranchText(b.id, before)
      const summary = before ? '' : `${b.topicSummary} ${b.entities.join(' ')}`
      const hay = new Set(terms(`${b.title} ${summary} ${recentContext}`))
      const matched = topic.filter((w) => hay.has(w)).length
      const lex = topic.length ? matched / topic.length : 0
      const vec = !before && qVec && vecMap.has(b.id) ? Math.max(0, cosine(qVec, vecMap.get(b.id)!)) : 0
      const ageMin = Math.max(0, (nowMs - Date.parse(b.lastRoutedAt || b.updatedAt)) / 60_000)
      const recency = Math.exp(-ageMin / 720) // ~12h half-decay
      const semantic = Math.max(lex, vec >= 0.45 ? vec : 0, lex * 0.6 + vec * 0.4)
      return { branch: b, lex, vec, matched, recency, semantic }
    })

    const lexOrder = [...metrics].filter((m) => m.lex > 0).sort((a, b) => b.lex - a.lex).map((m) => m.branch.id)
    const vecOrder = [...metrics].filter((m) => m.vec >= 0.45).sort((a, b) => b.vec - a.vec).map((m) => m.branch.id)
    const recOrder = [...metrics].sort((a, b) => b.recency - a.recency).map((m) => m.branch.id)
    const rrf = reciprocalRankFusion([lexOrder, vecOrder, recOrder], 60)

    const ranked = metrics
      .map((m) => ({
        ...m,
        rrf: rrf.get(m.branch.id) ?? 0,
        score: m.semantic * 0.72 + (rrf.get(m.branch.id) ?? 0) * 6 + (m.branch.id === active.id && elapsedMs <= SOFT_INERTIA_MS ? 0.14 : 0),
      }))
      .sort((a, b) => b.score - a.score)

    const top = ranked[0]
    const second = ranked[1]
    const activeMetric = ranked.find((r) => r.branch.id === active.id)

    // Helper: attach a lightweight read-only recency bridge when switching away from a very recently active branch,
    // so Faro never wakes up with total amnesia about what it was literally doing minutes earlier.
    const recencyBridge = (targetId: string, reason: string): string[] => {
      if (refocused || targetId === active.id || elapsedMs > RECENCY_BRIDGE_MS || active.messageCount === 0) return []
      branches.recordBridge(targetId, active.id, reason)
      return [active.id]
    }

    // A proposal is read-only. Only this verifier can fork, activate another branch, or install a bridge.
    const apply = (proposal: RouteDecision, modelConfirms = false): RouteDecision => {
      const fork = proposal.action === 'fork'
      const changes = fork || proposal.branchId !== active.id
      if (changes) {
        const target = fork ? NEW_TOPIC : proposal.branchId
        const earlier = recentObservations(this.app, active.id, nowMs)
        const verdict = checkTopic({
          candidate: target, words: cleanText, earlier,
          metric: ranked.find(r => r.branch.id === target),
          activeScore: activeMetric?.semantic ?? 0,
          otherScore: Math.max(0, ...metrics.filter(r => r.branch.id !== active.id && r.branch.id !== target).map(r => r.semantic)),
          bestScore: Math.max(0, ...metrics.map(r => r.semantic)), named: named.length === 1 && named[0]!.id === target,
          explicit: refocused, modelConfirms,
          supportedLead: modelConfirms && !fork && earlier.some(row => row.hint === target && this.supportsTopic(target, row.content)),
        })
        if (!verdict.confirmed) {
          branches.setActiveBranch(active.id)
          return { action: 'stay', branchId: active.id, bridgeIds: verdict.mayConsult ? [target] : [],
            reason: 'awaiting-topic-evidence', tier: proposal.tier, hint: target }
        }
        if (!fork) {
          const live = branches.getBranch(target)
          if (!live || live.incognito || live.status === 'archived' || !all.some(b => b.id === target)) {
            return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'topic-unavailable', tier: 'inertia' }
          }
        }
        const seqs = earlier.filter(row => row.hint === target).map(row => row.seq).reverse()
        if (seqs.length) proposal.earlier = { branchId: active.id, seqs }
        if (fork) {
          const title = proposal.title || deriveBranchTitle(observations[0]?.content || cleanText)
          const created = branches.forkBranch(agentId, { title, parentId: trunkId, titleBy: 'words' })
          proposal = { ...proposal, branchId: created.id, title: created.title }
        } else branches.setActiveBranch(proposal.branchId)
        if (!proposal.bridgeIds.length) proposal.bridgeIds = recencyBridge(proposal.branchId, 'verified-topic-continuity')
      }
      // A bridge may consult another topic without taking the conversation there.
      for (const ref of proposal.bridgeIds) {
        if (ref !== active.id) branches.recordBridge(proposal.branchId, ref, 'verified-topic-reference')
      }
      return proposal
    }

    if (named.length === 1 && named[0]!.id !== active.id) {
      return apply({ action: 'switch', branchId: named[0]!.id, bridgeIds: [], reason: 'topic-title', tier: 'hybrid' })
    }

    // Strong match with active branch → STAY
    if (!refocused && activeMetric && (!top || top.branch.id === active.id || top.semantic < activeMetric.semantic + 0.16) && (activeMetric.semantic >= 0.28 || (activeMetric.branch.id === top?.branch.id && elapsedMs <= SOFT_INERTIA_MS && activeMetric.semantic >= 0.14))) {
      // Check if user is explicitly bridging active branch with a second strong branch!
      const cross = ranked.find((r) => r.branch.id !== active.id && r.semantic >= 0.34 && r.matched >= 2)
      if (cross && /\b(compar\w*|combin\w*|relacion\w*|contrast\w*|connect|both|ambos)\b/.test(normText)) {
        branches.setActiveBranch(active.id)
        return apply({ action: 'bridge', branchId: active.id, bridgeIds: [cross.branch.id], reason: 'hybrid-bridge-from-active', tier: 'hybrid' })
      }
      if (cross && activeMetric.semantic < 0.5 && cross.semantic >= activeMetric.semantic) {
        return apply({ action: 'switch', branchId: cross.branch.id, bridgeIds: [], reason: 'overlapping-topics', tier: 'hybrid' })
      }
      branches.setActiveBranch(active.id)
      return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'hybrid-stay-active', tier: 'hybrid' }
    }

    // Clear match to another existing branch → SWITCH (supports both lexical and strong pure-semantic matches)
    const switchThreshold = elapsedMs <= INERTIA_MS ? 0.40 : 0.35
    const minSwitchMatched = refocused || namesAnother ? 1 : elapsedMs <= INERTIA_MS ? 2 : 1
    const strongSemanticMatch = top ? top.vec >= 0.72 : false
    if (
      top &&
      top.branch.id !== active.id &&
      top.semantic >= switchThreshold &&
      (top.matched >= minSwitchMatched || strongSemanticMatch) &&
      top.semantic >= (activeMetric?.semantic ?? 0) + 0.16
    ) {
      if (!refocused && second && second.branch.id !== top.branch.id && second.semantic >= 0.34 && (second.matched >= 2 || second.vec >= 0.72)) {
        return apply({ action: 'bridge', branchId: top.branch.id, bridgeIds: [second.branch.id], reason: 'hybrid-switch-and-bridge', tier: 'hybrid' })
      }
      return apply({ action: 'switch', branchId: top.branch.id, bridgeIds: [], reason: 'hybrid-switch-existing', tier: 'hybrid' })
    }

    // Lazy Branching:
    // - Only fork when the message is genuinely substantive (`qTerms.length >= 5 && cleanText.length >= 45`) and has
    //   near-zero overlap with a mature active branch.
    // - Short/casual/operational messages NEVER get kicked to Trunk while the active branch is recent: they STAY!
    const activeHasSubstance = active.turnCount >= 2 || active.messageCount >= 4
    const activeOverlap = activeMetric?.semantic ?? 0
    const earlierFork = observations[0]?.hint === NEW_TOPIC ? observations[0] : undefined
    const canCheckLocally = !earlierFork || agreesWithEarlier(cleanText, earlierFork.content)
    const substantive = qTerms.length >= 5 && cleanText.length >= 45
    const possibleNewTopic = activeOverlap < 0.12 &&
      (activeHasSubstance || earlierFork || refocused || (active.role === 'trunk' && populated.length > 0)) &&
      (substantive || ((refocused || earlierFork) && qTerms.length >= 2))
    const newTopic: RouteDecision = { action: 'fork', branchId: active.id, bridgeIds: [], reason: 'hybrid-new-topic-fork', tier: 'hybrid' }
    // Tier 2: an ambiguous case, or a new topic in local words alone — the micro-LLM router weighs it when available
    // and privacy-safe (a question inside the trip, «¿cuánto tarda la renovación del pasaporte?», is still the trip).
    const askModel = opts.useModel !== false && allowRemoteRouting && qTerms.length >= 3 && (populated.length >= 2 || possibleNewTopic)
    if (possibleNewTopic && canCheckLocally && !askModel) return apply(newTopic)
    if (askModel) {
      const llmDecision = await this.microLlmRoute(cleanText, active, ranked.slice(0, 6).map(r => r.branch), elapsedMs, observations[0]?.content)
      if (llmDecision) return apply(llmDecision.proposal, llmDecision.confirmsEarlier)
    }

    // No model to weigh it: local evidence decides. An unrelated lead is not a vote for the preceding guess; this turn
    // is kept as a fresh starting point.
    if (possibleNewTopic && (canCheckLocally || substantive || refocused)) return apply(newTopic)

    // Default: stay in active branch (preserving context & prompt cache!)
    branches.setActiveBranch(active.id)
    return { action: 'stay', branchId: active.id, bridgeIds: [], reason: 'default-stay', tier: 'hybrid' }
  }

  /**
   * The branch she answers when she writes in the trunk, decided here so that every screen agrees: what one screen
   * last sent to says nothing about what she sees now. A branch that waits for her (a question, a permission, a code,
   * her hands on the Mac) once it is on her trunk (`seenSeq`: the newest message she had there) and Faro spoke there
   * after her last words, the lowest first; else the branch of her newest words since that trunk (a send still
   * settling, another screen); else the branch of the newest message she saw. Without `seenSeq` (a send from outside
   * the trunk, ⌥Space), the newest message on it.
   */
  trunkContext(agentId: string, seenSeq?: number): string {
    const db = this.app.db
    const trunkId = this.app.branches.ensureTrunk(agentId)
    // Messages are walked newest first by their global seq (the table's key; `+` keeps SQLite off the per-chat index,
    // which would read every message of every chat and sort them), among her chats on the trunk.
    const chats = `SELECT c.id FROM conversations c LEFT JOIN branch_meta bm ON bm.conversation_id = c.id
      WHERE c.agent_id = ? AND c.kind = 'chat' AND c.incognito = 0 AND COALESCE(bm.status, 'active') != 'archived'`
    type Row = { conversation_id: string; seq: number; role: string; source: string | null; meta: string | null }
    const page = (below: number, where: string, ...params: (string | number)[]) => db.all<Row>(
      `SELECT m.conversation_id, m.seq, m.role, m.source, m.meta FROM messages m
       WHERE m.seq < ? AND m.hidden = 0 AND ${where} AND +m.conversation_id IN (${chats})
       ORDER BY m.seq DESC LIMIT 50`, below, ...params, agentId)
    const isHers = (r: Row) => herWord({ role: r.role, source: r.source, hidden: false, meta: parseJson<Record<string, unknown> | null>(r.meta, null) })
    /** Her newest words above `floor`, read fifty user rows at a time (other agents' results and notes are user rows too). */
    const newestHers = (floor: number): Row | undefined => {
      let below = Number.MAX_SAFE_INTEGER
      for (let pages = 0; pages < 10; pages++) {
        const rows = page(below, "m.role = 'user' AND m.seq > ?", floor)
        const found = rows.find(isHers)
        if (found || rows.length < 50) return found
        below = rows.at(-1)!.seq
      }
      return undefined
    }
    if (seenSeq !== undefined) {
      const herLast = newestHers(0)?.seq ?? 0
      const top = (id: string) => db.get<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM messages WHERE conversation_id = ? AND hidden = 0', id)?.seq ?? 0
      const waiting = this.app.branches.listBranches(agentId, { limit: 40 })
        .filter((b) => this.hasPendingInteraction(b.id))
        .map((b) => ({ id: b.id, at: top(b.id) }))
        .filter((b) => b.at <= seenSeq && b.at >= herLast)
        .sort((a, b) => b.at - a.at)
      if (waiting[0]) return waiting[0].id
      const since = newestHers(seenSeq)
      if (since) return since.conversation_id
    }
    return page(seenSeq === undefined ? Number.MAX_SAFE_INTEGER : seenSeq + 1, '1 = 1')[0]?.conversation_id ?? trunkId
  }

  /** Whether an earlier turn's words stand on their own for that branch: its title, its topic and its recent words. */
  supportsTopic(branchId: string, words: string): boolean {
    const branch = this.app.branches.getBranch(branchId)
    if (!branch) return false
    const hay = new Set(terms(`${branch.title} ${branch.topicSummary} ${branch.entities.join(' ')} ${this.recentBranchText(branchId)}`))
    const own = topicWords(words)
    const matched = own.filter((w) => hay.has(w)).length
    return matched >= 2 && matched / own.length >= 0.35
  }

  hasPendingInteraction(conversationId: string): boolean {
    if (this.app.bridge.control?.(conversationId)) return true
    if (codeWaiting(conversationId)) return true
    if (this.app.db.get("SELECT 1 FROM asks WHERE conversation_id = ? AND status = 'open' LIMIT 1", conversationId)) return true
    if (this.app.db.get("SELECT 1 FROM approvals WHERE conversation_id = ? AND status = 'pending' LIMIT 1", conversationId)) return true
    try {
      if (
        this.app.db.get(
          "SELECT 1 FROM vault_create_requests WHERE conversation_id = ? AND json_extract(payload, '$.status') = 'pending' AND json_extract(payload, '$.expiresAt') > ? LIMIT 1",
          conversationId,
          new Date().toISOString(),
        )
      ) {
        return true
      }
    } catch {}
    return false
  }

  /** Recent user + assistant text on a branch (excluding masked codes), so follow-ups referencing Faro's last reply match cleanly. */
  private recentBranchText(conversationId: string, before?: number): string {
    const userRows = this.app.db
      .all<{ content: string }>(
        `SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND COALESCE(source, '') != 'code' AND seq < ? AND ${settledUser} ORDER BY seq DESC LIMIT 4`,
        conversationId, before ?? Number.MAX_SAFE_INTEGER,
      )
      .map((r) => r.content)
      .filter((t) => !/^•{4,}$/.test(t.trim()))
    const assistantRows = this.app.db
      .all<{ content: string }>(
        `SELECT content FROM messages WHERE conversation_id = ? AND role = 'assistant' AND hidden = 0 AND content != '' AND seq < ? AND ${settledReply} ORDER BY seq DESC LIMIT 2`,
        conversationId, before ?? Number.MAX_SAFE_INTEGER,
      )
      .map((r) => truncate(r.content, 240))
    return [...userRows, ...assistantRows].join(' ')
  }

  private lastAssistantReply(conversationId: string): string {
    const row = this.app.db.get<{ content: string }>(
      `SELECT content FROM messages WHERE conversation_id = ? AND role = 'assistant' AND hidden = 0 AND content != '' AND ${settledReply} ORDER BY seq DESC LIMIT 1`,
      conversationId,
    )
    return row?.content ? truncate(row.content.replace(/\s+/g, ' ').trim(), 220) : ''
  }

  /**
   * The micro-LLM's proposal, within one deadline for all of it: reading the provider's settings and model list
   * included, and a provider that does not let go when asked to stop. Past it, the send goes on without it.
   */
  private async microLlmRoute(text: string, active: BranchInfo, candidates: BranchInfo[], elapsedMs: number, previous?: string): Promise<{ proposal: RouteDecision; confirmsEarlier: boolean } | null> {
    const ctrl = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        ctrl.abort()
        resolve(null)
      }, ROUTER_DEADLINE_MS)
    })
    try {
      return await Promise.race([this.askRouter(text, active, candidates, elapsedMs, previous, ctrl.signal), deadline])
    } finally {
      clearTimeout(timer)
    }
  }

  private async askRouter(text: string, active: BranchInfo, candidates: BranchInfo[], elapsedMs: number, previous: string | undefined, signal: AbortSignal): Promise<{ proposal: RouteDecision; confirmsEarlier: boolean } | null> {
    const main = this.app.agents.main()
    if (!main) return null
    const chosen = this.app.reflection.model(main, false)
    // It routes her message as she sends it: part of answering her, so a plan kept from background work serves it too.
    const status = this.app.providers.list().find((p) => p.id === chosen.provider && p.enabled && p.configured)
    if (!status) return null

    const lastReply = this.lastAssistantReply(active.id)
    const contextSafe = (c: BranchInfo) => safeTopicText(c.title) && safeTopicText(c.topicSummary)
    if (!contextSafe(active) || !safeTopicText(lastReply)) return null
    const safeCandidates = candidates.filter((c) => !c.incognito && bankCarried(this.app.db, c.id) === 0 && contextSafe(c))
    const validIds = new Set(safeCandidates.map((c) => c.id))
    validIds.add(active.id)
    const payload = {
      active: {
        id: active.id,
        title: active.title,
        summary: truncate(active.topicSummary, 160),
        lastActiveSecAgo: Math.round(elapsedMs / 1000),
        lastAssistantReply: lastReply,
      },
      candidates: safeCandidates.map((c) => ({ id: c.id, title: c.title, summary: truncate(c.topicSummary, 140), turns: c.turnCount })),
      message: truncate(text, 350),
      earlier: previous && safeTopicText(previous) ? truncate(previous, 350) : undefined,
    }

    try {
      const provider = this.app.providers.get(chosen.provider)
      const cfg = await this.app.providers.config(chosen.provider)
      if (signal.aborted) return null
      let reply = ''
      for await (const ev of provider.chat(
          {
            model: chosen.model,
            system: ROUTER_PROMPT,
            messages: [{ role: 'user', content: JSON.stringify(payload) }],
            tools: [],
            reasoning: 'off',
            cacheKey: 'router',
            userId: this.app.installId,
            agentId: main.id,
            maxTokens: 160,
            signal,
          },
          cfg,
        )) {
        if (ev.type === 'text') reply += ev.delta
        if (ev.type === 'done' && ev.usage) {
          const u = ev.usage
          if (typeof u.costUsd === 'number' && u.costUsd > 0) this.app.memory.addSpend(u.costUsd)
        }
      }
      if (signal.aborted) return null

      const parsed = parseJsonLoose(reply)
      const action = parsed?.action
      if (!['stay', 'switch', 'bridge', 'fork'].includes(action)) return null
      const target = action === 'stay' || action === 'fork' ? active.id : parsed.branchId
      if (!validIds.has(target)) return null
      const refs: string[] = action === 'bridge' && Array.isArray(parsed.bridgeIds)
        ? parsed.bridgeIds.filter((id: unknown) => typeof id === 'string' && validIds.has(id) && id !== target).slice(0, 2)
        : []
      return {
        proposal: { action, branchId: target, bridgeIds: refs, reason: 'llm-' + action, tier: 'llm',
          ...(action === 'fork' && typeof parsed.title === 'string' ? { title: clipTitle(parsed.title) } : {}) },
        confirmsEarlier: parsed.confirmsEarlier === true,
      }
    } catch (e: any) {
      log.warn('branch micro-router fallback:', e?.message ?? e)
    }
    return null
  }
}
