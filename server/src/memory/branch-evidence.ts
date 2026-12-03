import type { App } from '../app.ts'
import { authenticationAnswerIn } from './authentication.ts'
import { sensitiveCategory } from './sensitive.ts'
import { detectStoredSecret, normalize, terms } from './memory.ts'

// Only a destination (or one of these markers) is attached to a real, accepted human message.
export const NEW_TOPIC = 'new'
export const NEUTRAL_TURN = 'neutral'
export const DISMISSED_TOPIC = 'dismissed'
// A provisional exchange is visible in the trunk but is not training evidence for the old topic.
export const settledUser = "(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.branchHint') END) IS NULL"
export const settledReply = `(SELECT CASE WHEN json_valid(u.meta) THEN json_extract(u.meta, '$.branchHint') END
  FROM messages u WHERE u.conversation_id=messages.conversation_id AND u.role='user' AND u.hidden=0
    AND u.seq<messages.seq ORDER BY u.seq DESC LIMIT 1) IS NULL`
/** How long her words hinted toward another topic stay a lead (recentObservations), and wait (reflect.ts). */
export const HINT_AGE_MS = 20 * 60_000
const MAX_AGE = HINT_AGE_MS
/** Her words hinted toward another topic (a branch, or a new one), as a message's meta keeps the hint. */
export function provisionalHint(meta: Record<string, unknown> | null | undefined): boolean {
  const hint = meta?.branchHint
  return typeof hint === 'string' && !!hint && hint !== NEUTRAL_TURN && hint !== DISMISSED_TOPIC
}
const NEUTRAL = /^(si|ok|okay|vale|dale|exacto|entiendo|continua|sigue|cuentame mas|dime mas|go on|yes|tell me more)$/
const FILLER = new Set('ahora aqui aparte quiero queria necesito podemos puedes buscar busca dime mira favor tambien sobre algo tengo estoy para este esta mejor think please want need would could about tell some help'.split(' '))

/** Text that may be sent to a background topic classifier or semantic index. */
export function safeTopicText(text: string): boolean {
  return !detectStoredSecret(text) && !sensitiveCategory(text) && !authenticationAnswerIn(text)
}

export function visibleTaskTitle(app: App, title: string, createdAt: string): boolean {
  if (!safeTopicText(title) || /[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d ().-]{6,}\d/.test(title)) return false
  return !app.memory.tombstoned(title, { saidAt: createdAt })
}

export function neutralTurn(text: string) { return NEUTRAL.test(normalize(text)) }

export interface EarlierTopicTurns { branchId: string; seqs: number[] }

type Observation = { seq: number; content: string; hint: string | null; created_at: string }
export function recentObservations(app: App, current: string, now: number): Observation[] {
  const rows = app.db.all<Observation>(
    `SELECT seq, substr(content, 1, 1200) AS content, created_at,
       CASE WHEN json_valid(meta) THEN json_extract(meta, '$.branchHint') END AS hint
     FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0
     ORDER BY seq DESC LIMIT 2`, current,
  )
  const kept: Observation[] = []
  for (const row of rows) {
    // An explicit selection, an ordinary turn, a secret or a contradictory topic ends the sequence.
    if (typeof row.hint !== 'string' || !row.hint || row.hint === DISMISSED_TOPIC || now - Date.parse(row.created_at) > MAX_AGE || detectStoredSecret(row.content)) break
    if (row.hint === NEUTRAL_TURN) {
      if (kept.length) break
      continue
    }
    if (kept.length && kept[0]!.hint !== row.hint) break
    // Two different, as-yet unnamed topics share the "new" marker. Keep only the current line of evidence.
    if (row.hint === NEW_TOPIC && kept.length && !agreesWithEarlier(kept[0]!.content, row.content)) break
    kept.push(row)
  }
  return kept
}

/** The words that say what a message is about: its terms without the ones any request starts with («quiero», «busca»). */
export function topicWords(text: string): string[] { return terms(text).filter(w => !FILLER.has(w)) }

export function agreesWithEarlier(text: string, earlier: string): boolean {
  const previous = new Set(topicWords(earlier))
  const current = topicWords(text)
  if (current.length < 2) return false
  const same = current.filter(word => previous.has(word))
  return same.length >= 2 || (same.length === 1 && same[0]!.length >= 5)
}

function independentTurns(observations: Observation[], target: string, text: string): Observation[] {
  const signature = (value: string) => topicWords(value).sort().join(' ')
  const current = signature(text)
  if (!current || (observations.length && signature(observations[0]!.content) === current)) return []
  const seen = new Set([current])
  return observations.filter(row => {
    const words = signature(row.content)
    if (row.hint !== target || !words || seen.has(words)) return false
    seen.add(words)
    return true
  })
}


type Match = { semantic: number; matched: number; vec: number }
type TopicCheck = {
  candidate: string
  words: string
  earlier: Observation[]
  metric?: Match
  activeScore: number
  otherScore: number
  bestScore: number
  named: boolean
  explicit: boolean
  modelConfirms: boolean
  /** An earlier turn hinted at this candidate stands on its own words for it (memory/branch-router.ts leadSupport). */
  supportedLead?: boolean
}

/** Two independent turns can confirm a distinct topic. A close call needs an additional turn and local support. */
export function checkTopic(check: TopicCheck): { confirmed: boolean; mayConsult: boolean } {
  const { candidate, words, metric } = check
  const prior = independentTurns(check.earlier, candidate, words)
  if (!topicWords(words).length) return { confirmed: false, mayConsult: false }
  if (candidate === NEW_TOPIC) {
    const sameTopic = !!prior.length && (agreesWithEarlier(words, prior[0]!.content) ||
      (prior.length >= 2 && check.modelConfirms && agreesWithEarlier(prior[0]!.content, prior[1]!.content)))
    return { confirmed: sameTopic && check.bestScore < 0.35, mayConsult: false }
  }
  // A lead an earlier turn of hers supported in its own words, which the model now confirms: two independent signs,
  // even when this turn shares few words with that topic («No, nunca les he echado abono» after «Los tomates de la
  // azotea tienen las hojas amarillas»). A classifier's certainty alone never moves the conversation.
  if (check.modelConfirms && check.supportedLead && prior.length > 0 && (metric?.semantic ?? 0) >= check.otherScore) return { confirmed: true, mayConsult: true }
  if (!metric || metric.semantic < 0.35 || (!metric.matched && metric.vec < 0.72)) {
    return { confirmed: false, mayConsult: false }
  }
  const competing = Math.max(check.activeScore, check.otherScore)
  const clear = check.named || metric.semantic >= competing + 0.12
  if (clear && (check.explicit || prior.length > 0)) return { confirmed: true, mayConsult: true }
  const leadsLocally = metric.semantic >= 0.45 && metric.matched >= 2 && metric.semantic > competing
  const corroborated = check.modelConfirms && metric.semantic > check.otherScore && metric.semantic >= check.activeScore - 0.05
  return { confirmed: prior.length >= 2 && (leadsLocally || corroborated), mayConsult: true }
}
