import type { App } from '../app.ts'
import { toolOutcome } from '../../../shared/tool-outcome.ts'
import type { Db } from '../db.ts'
import { isVaultSecretText } from '../../../shared/vault-chat.ts'
import { privateAsWritten } from '../../../shared/as-written.ts'
import { credentialSolicitation, hasCredentialSubject, secretShapedReply, type AskPrivacyContext } from '../../../shared/ask-privacy.ts'
import { bus } from '../bus.ts'
import { ALERT_LEVELS, alertBudget, BUDGET_HELD, lockScreenText, retiredReason, type DigestItem, type HeldRetry, type Notification, type NoticeAsk } from './basics.ts'
import { answerRoutine, closeProposal, routineChoice, type RoutineSpec } from './automations.ts'
import { dayOf, DEFAULT_QUIET, isQuiet, lastPresence, lastWakeDay, nextAt, rhythm, toMinutes, wakeDay, type QuietHours } from './rhythm.ts'
import { containedIn, detectSecret, normalize, terms } from '../memory/memory.ts'
import { id, log, now, parseJson, UserError } from '../util.ts'
import { language, say, sayAll } from '../i18n/index.ts'
import type { Principal } from '../api/auth.ts'
import type { VaultEditReview } from '../../../shared/vault-edit-review.ts'
import { answerVaultEdit, hasVaultEditProposal, vaultEditReview } from './vault-edit-proposals.ts'
import { recordAuthenticatedAskDecision } from './ask-decisions.ts'
import { acceptGuard, acceptNow, closeSuggestion, proposalLine, specOf, suggestionAskClosed, suggestionRow, suggestionView, type SuggestionView } from './agent-suggestion-store.ts'

/*
 * Triage (docs/proactividad-v2.md §3–4, §6; docs/profundidad/02-proactividad.md), enforced here whatever the model says:
 *
 *  - notify_user has a level: silencio (only the Bitácora), resumen (the inbox without a sound, then the next
 *    digest; the default), ahora (rings), preguntar (ask_person). «ahora» is the agent's call, for whatever reason it
 *    judges worth it, said in its own words (they stay with the notice); it is told how many rang today and when.
 *    What she asked for (hers: her chat, a reminder, routine or «avísame si…» of hers — decided here from where the
 *    turn runs, never claimed by the model) always rings, also in her quiet hours. In them, nothing else does but a
 *    security question whose answer cannot wait (a password changed, two-step verification removed, money moved, an
 *    account taken) — a blocked attempt waits for her waking up. What a turn that read content from outside writes in
 *    a title, a subject or a reason lifts no limit and makes nothing urgent: on Faro's own initiative it rings at most
 *    once an hour and not past the day's count she chose, which only counts what Faro's own initiative really rang.
 *    What she asked for is not held by the hour even then: each of her tasks (a routine, a reminder, an «avísame si…»,
 *    her chat) has the day's count of its own, so two of her watches never hold each other. A ring is counted in the
 *    conversation whose news made it (in none when that turn read nothing from outside), and news such a turn of hers
 *    adds to a question that rang for her this hour with words from outside, whoever rang it, does not ring it again.
 *    A question's own words do more, at night only: asked with urgente_de_noche and checked out by them
 *    (nightJustified), it rings at once and urgent past the hour and the day's count, also from such a turn, and no
 *    count bounds how many of those ring in a night. Nothing else is urgent.
 *  - What wanted to ring and was held is not lost until tomorrow: when the hour passes it rings (redeliverHeld);
 *    what the budget held goes into a free catch-up digest («Lo que te esperaba») when she is back or by a net; what
 *    the quiet hours held goes into the digest at her waking up. A notice with a deadline that passed stops trying.
 *  - One live item per subject (thread): a newer notice replaces the unread older notices; a question is the live
 *    item of its subject, so news on it go into the question's card (and may make it ring) instead of withdrawing it.
 *  - Questions (asks) have 2–4 options plus «Más tarde». One she answered lately is never asked again; one she let
 *    expire only if a device showed it to her (or she wrote in its chat). One she never saw does not expire before
 *    the digest after her next waking up carried it, and neither does an unanswered one about money or security.
 *    Answering resumes the agent once, in a hidden turn, in the chat where the card is; what came of it (done, or
 *    what failed) is kept on the card, and a failure is told to her even if she answered from a lock screen.
 *  - The digest bundles what waited (resumen notices, open questions, paused routines) into one free notice that
 *    carries the buttons of its first question.
 */

export type Nivel = 'silencio' | 'resumen' | 'ahora' | 'preguntar'
export const NIVELES: readonly Nivel[] = ['silencio', 'resumen', 'ahora', 'preguntar']
/** Where a notice comes from: her chat, a scheduled task, or Faro's own background work (vigía, checks, delegations). */
export type Origin = 'chat' | 'task' | 'background'

/** What may wake her at night, as a question (ask_person urgente_de_noche): an account or money under way, not a blocked attempt. */
export const NIGHT_REASONS = ['contraseña_cambiada', 'verificacion_quitada', 'dinero_movido', 'cuenta_tomada'] as const
export type NightReason = (typeof NIGHT_REASONS)[number]
/** The held reasons. */
export const QUIET_HELD = 'horas tranquilas'
export const HOUR_HELD = 'ya hubo un aviso en la última hora'
const HOUR_MS = 3_600_000
/** A question she ignored (shown, unanswered, expired) is not asked again for this long; one she answered, for ANSWERED_DAYS. */
const IGNORED_DAYS = 14
const ANSWERED_DAYS = 7
/** After her next waking up, an unseen (or money/security) question still lives this long: the digest carried it. */
const AFTER_WAKE_MS = 2 * HOUR_MS
/** A held «ahora» keeps trying to ring for this long; then it simply waits in the inbox for the next digest. */
const RETRY_HOURS = 12
/** What the budget held goes out bundled when she is back (≥ this long after it was held)… */
const CATCHUP_AFTER_MS = 10 * 60_000
/** …or, as a net, this long after it was held; and catch-ups are this far apart. */
const CATCHUP_NET_MS = 3 * HOUR_MS
const CATCHUP_GAP_MS = 2 * HOUR_MS
/** «Más tarde» · «Later»: its label in her language when it is shown; recognized in any language when an agent writes it. */
export const LATER = {
  id: 'later' as const,
  get label(): string {
    return say('attention.later')
  },
}
/** The held reason of a question a digest already carried. */
const IN_DIGEST = 'en un resumen'
/** The held reason of a question whose wish to ring came with news the day's count of its task of hers held. */
const NEWS_HELD = 'su novedad llegó con el día de su tarea gastado'

const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

export type AttentionApp = Pick<App, 'db' | 'notifications' | 'activity'>

// ── What weighs, read in code (docs/profundidad: her 3 a.m. security mail) ──────────────────────────────
//
// Security and money lead the digest and outlive the night whatever level or reason the model gave: an ask without
// por_que_ahora about «un intento de entrar en tu cuenta» is still security. Read from the words of the subject,
// the question or the title and what it says, on plain text (lower case, no accents). It only orders what waits and
// keeps a question alive: a model (or a mail it read) writes those words, so they never lift a limit nor make
// anything urgent.

const plainText = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ')

/** The same idea in both languages as one pattern (each part is a whole pattern, anchored or bounded by itself). */
const either = (es: RegExp, en: RegExp) => new RegExp(`${es.source}|${en.source}`)

/** An account someone tried to get into, or a way into it: a sign-in, a password, two-step verification, a code. */
const SECURITY_WORDS = either(
  /\b(inicios? de sesion|iniciar sesion|intentos? (de |para )?(acceso|acceder|entrar|inicio|iniciar|login)|acceso (no autorizado|sospechoso|bloqueado|indebido)|(acceso|entrada|acceder|entrar) (a|en) (tu|su) \S+( \S+)? desde|(acceso|entrar|acceder|entrada|inicio)\b[^.\n]{0,40}\b(bloquead[oa]|bloquearon|bloqueamos)|(bloquead[oa]|bloquearon|bloqueamos)\b[^.\n]{0,40}\b(acceso|entrar|acceder|intento)|alguien (intento|ha intentado|entro|accedio|inicio)|contrasena|contrasenas|password|verificacion en (dos|2) pasos|doble factor|2fa|autenticacion|codigo de (verificacion|seguridad|acceso)|alerta de seguridad|aviso de seguridad|actividad (sospechosa|inusual)|cuenta (bloqueada|comprometida|hackeada|robada|suspendida|tomada)|phishing|suplanta\w*|sign ?in attempt|login attempt|security alert|unusual activity)\b/,
  /\b(sign ?ins?|signed in|logged in|log ?ins?|unauthori[sz]ed (access|sign ?in|login)|suspicious (sign ?in|login|activity|access)|passwords?|passcodes?|(two|2) ?step|(two|2) ?factor|2fa|mfa|(verification|security|one time|login) codes?|security (alerts?|notices?)|unusual activity|account (locked|compromised|hacked|suspended|taken over|hijacked)|someone (tried|signed|logged|accessed|got into|broke into)|phishing)\b/,
)
/** Money that moved, or may have, that she may not recognize: a charge, a transfer, a withdrawal, a card purchase. */
const MONEY_WORDS = either(
  /\b(cargos?|cobros?|cargad[oa]s?|cobrad[oa]s?|transferencias?|bizum|retirada|reintegro|reconoc\w*|fraude\w*|fraudulent[oa]s?|sospechos[oa]s?|con (tu|su) tarjeta|tarjeta (terminada|acabada) en|movimientos? (en|de) (tu|su) cuenta|recibo devuelto|domiciliacion devuelta)\b/,
  /\b(charges?|charged|transfers?|transferred|withdrawals?|withdrew|debits?|debited|fraud\w*|suspicious|unauthori[sz]ed|unrecogni[sz]ed|recogni[sz]e\w*|with your card|card ending( in| with)?|transactions? (on|in|from) your (account|card)|returned payment|bounced)\b/,
)
/** The digit run before a currency is bounded: an unbounded one is quadratic on a long text of digits and dots. */
const MONEY_AMOUNT = /\d[\d.,]{0,24}\s?(€|eur\b|euros\b|usd\b|dolares\b|dollars?\b|\$|£)|[€$£]\s?\d/

export type Weight = 'seguridad' | 'dinero'

/** Whether these words are about security (first) or money that moved (second), or neither. */
export function weightOf(...texts: (string | null | undefined)[]): Weight | null {
  const t = plainText(texts.filter(Boolean).join(' \n '))
  if (SECURITY_WORDS.test(t)) return 'seguridad'
  if (MONEY_AMOUNT.test(t) && MONEY_WORDS.test(t)) return 'dinero'
  return null
}

const weightRank = (w: Weight | null) => (w === 'seguridad' ? 0 : w === 'dinero' ? 1 : 2)

/** A subject's key: what the agent named it, or the key words of the title or question. */
export function threadKey(asunto: unknown, fallback: string): string {
  const named = typeof asunto === 'string' ? normalize(asunto) : ''
  const base = named || terms(fallback).slice(0, 6).join(' ')
  return base.replace(/ /g, '-').slice(0, 60) || 'general'
}

/**
 * Alerts an agent's triage let ring since then (what counts for «at most one an hour»): not a handoff («Te toca…»,
 * no level), not a system notice, not what was held.
 */
export function alertsSince(db: Db, since: Date): number {
  return Number(db.get("SELECT COUNT(*) AS n FROM notifications WHERE alert = 1 AND nivel IS NOT NULL AND kind IN ('notice', 'ask') AND created_at >= ?", since.toISOString())?.n ?? 0)
}

/**
 * Alerts the tainted turns of one of her tasks (a routine, a reminder, an «avísame si…», her chat: the conversation its
 * run is in) let ring since then: keeps outside content from flooding her phone without throttling deterministic
 * alarms, and without one watch of hers holding another. A question's card is in her chat; its run is `from`, and when
 * news of another conversation made it ring, that one (`by`); news of a clean turn (`byClean`) was no tainted turn's.
 */
function taintedHersSince(db: Db, since: Date, conversationId: string | null | undefined): number {
  return Number(
    db.get(
      "SELECT COUNT(*) AS n FROM notifications WHERE alert = 1 AND nivel IS NOT NULL AND kind IN ('notice', 'ask') AND agent_id IS NOT NULL AND COALESCE(json_extract(data, '$.deterministic'), 0) = 0 AND json_extract(data, '$.tainted') = 1 AND COALESCE(json_extract(data, '$.byClean'), 0) = 0 AND json_extract(data, '$.hers') = 1 AND COALESCE(json_extract(data, '$.by'), json_extract(data, '$.from'), conversation_id) IS ? AND created_at >= ?",
      conversationId ?? null,
      since.toISOString(),
    )?.n ?? 0,
  )
}

/**
 * Whether a question rang for her in the last hour, since it was asked, with words read outside in it (its own, or the
 * news' that rang it), whoever rang it: her clean turn's news too, though that ring spends no one's day. News from a turn
 * of hers that read outside content rings it again at most once an hour: what each of her tasks may ring a day is its
 * own, but one question's card is not rung at every mail of a thread.
 */
function rangFromOutside(db: Db, r: Pick<AskRow, 'thread' | 'created_at'>, at: Date): boolean {
  const since = new Date(Math.max(at.getTime() - HOUR_MS, Date.parse(r.created_at))).toISOString()
  return !!db.get(
    "SELECT 1 FROM notifications WHERE kind = 'ask' AND alert = 1 AND thread = ? AND agent_id IS NOT NULL AND COALESCE(json_extract(data, '$.deterministic'), 0) = 0 AND json_extract(data, '$.tainted') = 1 AND json_extract(data, '$.hers') = 1 AND created_at >= ? LIMIT 1",
    r.thread,
    since,
  )
}

/** How many a day each of her tasks may ring when its run read outside content: what she chose, and the normal count when she turned Faro's own off. */
export function taskDayCap(db: Db): number {
  const budget = alertBudget(db)
  return budget > 0 ? budget : ALERT_LEVELS.normal
}

/**
 * The agent's reason, in its own words, as it may be kept with the notice and shown with it: one short line, with no
 * code, key, card number or link's query (as a lock screen). Empty: none.
 */
export function reasonOf(v: unknown): string | null {
  const t = typeof v === 'string' ? lockScreenText(v, 160) : ''
  return t && !retiredReason(t) ? t : null
}

/**
 * What a reason weighs, to order the digest. Older rows kept one of the fixed reasons of then («seguridad», «dinero»);
 * a reason in the agent's own words weighs what its words say.
 */
function reasonWeight(why: string | null | undefined): Weight | null {
  if (why === 'seguridad' || why === 'dinero') return why
  return why ? weightOf(why) : null
}

export interface Triage {
  nivel: 'silencio' | 'resumen' | 'ahora'
  /** The reason it rang for, in the agent's words (null when it gave none, or it did not ring). */
  why: string | null
  /** Why it waits although «ahora» was asked for. */
  held: string | null
  /** When it is held for now: the reason it asked to ring for ('' when it gave none), so it may ring later. */
  asked: string | null
}

export interface TriageInput {
  nivel?: unknown
  porQueAhora?: unknown
  urgency?: unknown
  origin: Origin
  at?: Date
  /** She asked for it: her chat, or a reminder, routine or «avísame si…» of hers (not one Faro set on its own). */
  hers?: boolean
  /** The turn that wrote it had read content from outside (an email, a page, what a watch found). */
  tainted?: boolean
  /** Deterministic system alarm (e.g. calendar reminderMinutes, never written by a model): never flood-throttled. */
  deterministic?: boolean
  /** The conversation its run is in (her chat, or the one of her task): what the day's count of hers is counted in. */
  conversationId?: string | null
  /** ask_person's urgente_de_noche: why a security question cannot wait for her waking up. */
  night?: unknown
}

/** The level a notice really gets. `urgency` is the old parameter: high meant «ahora». */
export function triage(db: Db, input: TriageInput): Triage {
  const at = input.at ?? new Date()
  const asked = input.nivel === 'silencio' || input.nivel === 'resumen' || input.nivel === 'ahora' ? input.nivel : input.urgency === 'high' ? 'ahora' : 'resumen'
  if (asked !== 'ahora') return { nivel: asked, why: null, held: null, asked: null }
  const why = reasonOf(input.porQueAhora)
  // What she asked for rings at its hour, whatever the hour — unrestricted when clean or a deterministic alarm.
  if (input.hers && (!input.tainted || input.deterministic)) return { nivel: 'ahora', why, held: null, asked: null }
  const wait = (held: string): Triage => ({ nivel: 'resumen', why: null, held, asked: why ?? '' })
  const quiet = isQuiet(rhythm(db, at).quiet, at)
  const nightEmergency = quiet && NIGHT_REASONS.includes(input.night as NightReason)
  if (quiet && !input.hers && !nightEmergency) return wait(QUIET_HELD)
  // Outside content cannot flood her phone by what it makes a notice say. Faro's own initiative from such a turn rings at
  // most once an hour, and within the day's count (notifications.send). What she asked for is not held by the hour (the
  // mail that woke a watch of hers is what she asked to hear about): each of her tasks has the day's count of its own,
  // her chat too, and with Faro's own initiative off (a count of 0) the normal count, so her watches and reminders still
  // ring. A night emergency that checked out (ask_person urgente_de_noche) passes both, each one: no count bounds those.
  if (input.tainted && !nightEmergency) {
    if (input.hers) {
      const start = new Date(at)
      start.setHours(0, 0, 0, 0)
      if (taintedHersSince(db, start, input.conversationId) >= taskDayCap(db)) return wait(BUDGET_HELD)
    } else if (alertsSince(db, new Date(at.getTime() - HOUR_MS)) >= 1) {
      return wait(HOUR_HELD)
    }
  }
  return { nivel: 'ahora', why, held: null, asked: null }
}

/**
 * Rings whatever Faro's own day's count: what she asked for (a tainted turn of hers keeps the count of its own task in
 * triage), and what an agent chose with nothing from outside in its turn.
 */
const freeRing = (hers?: boolean, tainted?: boolean) => !!hers || !tainted

/**
 * Urgency of what rings. Only a night emergency that checked out may break through a Focus: what decides is the
 * question's own evidence (nightJustified), never the words of a title, a subject or a reason that a model — or a mail
 * it read — wrote. The model decides whether something rings (its level); it does not rank itself above her Focus.
 */
const urgencyOf = (rings: boolean, nightEmergency?: boolean) => (!rings ? 'low' : nightEmergency ? 'high' : 'normal')

/** What rang today on Faro's own initiative, before a notice is delivered: what ringFacts tells the agent. */
export type RangToday = { count: number; last: string | null }

/**
 * What the agent is told after it chose «ahora» (whether it rang or not): how many rang today on Faro's own initiative
 * and when the last did, and how many a day she chose. So it judges the next one itself. `prior`: before this one.
 */
export function ringFacts(prior: RangToday, perDay: number, rang: boolean): string {
  const when = prior.last ? ` (${rang ? 'el anterior' : 'el último'} a las ${hhmm(new Date(prior.last))})` : ''
  return `${rang ? 'Con este, hoy' : 'Hoy'} han sonado ${prior.count + (rang ? 1 : 0)} por iniciativa de Faro${when}; ella eligió unos ${perDay} al día.`
}

/**
 * Older live notices on a subject (unread, not replaced, from an agent, this week) leave every device. `by` is what
 * replaced them (a notice, or a question that has none). Questions are not touched here: only a newer question on
 * a subject withdraws the older one (createAsk).
 */
export function supersede(app: AttentionApp, thread: string, by: string, before?: string): string[] {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString()
  // `before`: only what is older than the replacing notice. A fact repeated returns its old notice, which must not
  // withdraw the newer ones that already replaced it.
  const ids = app.db
    .all<{ id: string }>("SELECT id FROM notifications WHERE thread = ? AND id != ? AND read = 0 AND replaced_by IS NULL AND kind IN ('notice', 'ask') AND created_at >= ? AND created_at <= ?", thread, by, since, before ?? '9999')
    .map((r) => r.id)
  return app.notifications.replace(ids, by)
}

export interface Delivered {
  nivel: Triage['nivel']
  held: string | null
  notification?: Notification
  replaced: string[]
  /** The open question on the same subject that took the news instead of a notice of its own. */
  mergedInto?: string
  /** That question rang because of the news. */
  rang?: boolean
  /** The same fact already went out (ISO time of that notice): nothing new was sent. */
  repeatedOf?: string
}

/** A deadline the agent gave («vigente_hasta»): an ISO date in the future, else none. */
function untilOf(v: unknown, at: Date): string | null {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) && t > at.getTime() ? new Date(t).toISOString() : null
}

/** notify_user after triage. */
export function deliverNotice(
  app: AttentionApp,
  input: {
    agentId: string | null
    conversationId: string | null
    title: string
    body: string
    nivel?: unknown
    porQueAhora?: unknown
    urgency?: unknown
    asunto?: unknown
    origin: Origin
    tainted?: boolean
    at?: Date
    /** She asked for it: her chat, or a reminder, routine or «avísame si…» of hers (decided from the turn, not the model). */
    hers?: boolean
    /** Deterministic system alarm (e.g. calendar reminderMinutes, never written by a model). */
    deterministic?: boolean
    /** Until when ringing is still worth it (ISO). */
    until?: unknown
    /** Durable identity of the fact this notice is about (docs/proactividad-v3.md §4): retries keep one notice. */
    fact?: string
    /** The iPhone's scheduled stand-in for the reminder this run is (services/notices.ts reminderStandIn). */
    standIn?: string
  },
): Delivered {
  const at = input.at ?? new Date()
  const deterministic = input.deterministic ?? input.agentId === null
  const t = triage(app.db, { nivel: input.nivel, porQueAhora: input.porQueAhora, urgency: input.urgency, origin: input.origin, at, hers: input.hers, tainted: input.tainted, deterministic, conversationId: input.conversationId })
  const free = freeRing(input.hers, input.tainted)
  const thread = threadKey(input.asunto, input.title)
  if (t.nivel === 'silencio') {
    // «Lo que vi y no te conté»: only the Bitácora.
    app.activity.add(input.agentId, 'quiet', say('attention.viLockscreentextYNoTeLoConte', { lockScreenText: lockScreenText(input.title, 80) }), { body: input.body.slice(0, 500), conversationId: input.conversationId, thread })
    return { nivel: 'silencio', held: null, replaced: [] }
  }
  // A question is the live item of its subject: news on it go into its card, and may make it ring.
  const open = app.db.get<AskRow>("SELECT * FROM asks WHERE thread = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1", thread)
  if (open) {
    addNews(app, open, input.title, input.body, at, !!input.tainted)
    // Told in its question's card: its producer must not tell it again on every beat (calendar-alarms.ts).
    if (input.fact) app.notifications.receipt(input.fact, { agentId: input.agentId, title: input.title, body: input.body, conversationId: input.conversationId, thread })
    // News a turn of hers wrote after reading outside content does not ring again a question that rang for her this
    // hour with words from outside, whoever rang it.
    const held = t.nivel === 'ahora' && input.hers && input.tainted && !deterministic && rangFromOutside(app.db, open, at) ? HOUR_HELD : t.held
    // The ring is the news' own: it is counted in the conversation that sent it, not in the question's, and in none when
    // that turn read nothing from outside (whatever the question's words carry).
    const rang = t.nivel === 'ahora' && !held && !!ringAsk(app, askRow(app.db, open.id)!, t.why ?? '', { free, hers: input.hers, tainted: input.tainted, deterministic, by: input.conversationId, byClean: !input.tainted })
    // Held for now (the hour, her quiet hours, the day's count): the question itself keeps the reason, and rings when it may.
    // The wish is the news': what the day's count of the task of hers that sent it held rings when that task has room
    // again, counted there, never on another conversation's count; or, as that task's own held notices, in the catch-up.
    const wanted = t.nivel === 'ahora' ? (t.why ?? '') : t.asked
    if (!rang && wanted !== null && open.why_now === null) {
      const spent = held === BUDGET_HELD && !!input.hers && !!input.tainted
      app.db.run('UPDATE asks SET why_now = ?, origin = ?, hers = ?, news_by = ?, reason = CASE WHEN ? AND reason IS NOT ? THEN ? ELSE reason END WHERE id = ?', wanted, input.origin, input.hers ? 1 : 0, input.conversationId, spent ? 1 : 0, IN_DIGEST, NEWS_HELD, open.id)
    }
    return { nivel: rang ? 'ahora' : 'resumen', held: rang ? null : (held ?? BUDGET_HELD), replaced: [], mergedInto: open.id, rang }
  }
  // What it asked to ring for: kept to ring later if it is held now ('' when it gave no reason).
  const why = t.nivel === 'ahora' ? (t.why ?? '') : t.asked
  // The fact's receipt never expires: when it has gone out before, say so instead of letting the sender think it rang now.
  const before = input.fact ? app.notifications.sent(input.fact) : undefined
  const n = app.notifications.send({
    agentId: input.agentId,
    title: input.title,
    body: input.body,
    urgency: urgencyOf(t.nivel === 'ahora'),
    conversationId: input.conversationId,
    // A durable producer's receipt: the same fact twice keeps one notice, across restarts too. Never inferred from text.
    ...(input.fact ? { idempotencyKey: input.fact } : {}),
    tainted: input.tainted,
    nivel: t.nivel,
    why: t.why,
    thread,
    held: t.held,
    free,
    hers: input.hers,
    deterministic,
    retry: why !== null ? { why, origin: input.origin, hers: input.hers || undefined, tainted: input.tainted || undefined, until: untilOf(input.until, at) } : undefined,
    ...(input.standIn ? { standIn: input.standIn } : {}),
  })
  const replaced = supersede(app, thread, n.id, n.createdAt)
  return { nivel: n.nivel ?? t.nivel, held: n.held, notification: n, replaced, ...(before ? { repeatedOf: before.createdAt } : {}) }
}

// ── Questions with options ────────────────────────────────────────────────────────────────────────────────

export interface AskOption {
  id: string
  label: string
  then: string
  recommended: boolean
}

export type AskStatus = 'open' | 'answered' | 'expired' | 'withdrawn'
export const ASK_STATUSES: readonly AskStatus[] = ['open', 'answered', 'expired', 'withdrawn']

/** What came of her answer: the agent's follow-up finished (done) or something in it failed (failed). */
export interface AskOutcome {
  status: 'done' | 'failed'
  text: string
  at: string
}

export interface Ask {
  vaultEdit?: VaultEditReview
  /** A new agent Faro proposes for a theme she keeps coming back to (services/agent-suggestions.ts). */
  agentSuggestion?: SuggestionView
  id: string
  agentId: string
  conversationId: string | null
  originConversationId: string | null
  question: string
  why: string
  options: AskOption[]
  replyPolicy: 'text_or_choice' | 'choice_only'
  status: AskStatus
  nivel: 'ahora' | 'resumen'
  later: boolean
  answer: { option: string | null; label: string; text: string | null; at: string } | null
  routine: boolean
  /** A device showed it to her (its notice, a digest that carried it, the card in a chat she was in). */
  seen: boolean
  /** After she answered: how the agent's follow-up went (null while it runs, or before). */
  outcome: AskOutcome | null
  expiresAt: string
  createdAt: string
  updatedAt: string
}

interface AskRow {
  id: string
  agent_id: string
  conversation_id: string | null
  origin_conversation_id: string | null
  thread: string
  question: string
  why: string
  options: string
  nivel: string
  reason: string | null
  status: AskStatus
  answer: string | null
  later_at: string | null
  notification_id: string | null
  routine: string | null
  agent_suggestion?: string | null
  tainted: number
  hers: number
  origin: string | null
  why_now: string | null
  /** The conversation whose news gave it its wish to ring (why_now): whose day's count judges and pays that wish. */
  news_by?: string | null
  night: string | null
  seen_at: string | null
  replied_at: string | null
  outcome: string | null
  expires_at: string
  created_at: string
  updated_at: string
}

function toAsk(r: AskRow, db: Db): Ask {
  const suggestion = r.agent_suggestion ? suggestionView(db, r.agent_suggestion) : undefined
  return {
    ...(vaultEditReview(db, r.id) ? { vaultEdit: vaultEditReview(db, r.id) } : {}),
    ...(suggestion ? { agentSuggestion: suggestion } : {}),
    id: r.id,
    agentId: r.agent_id,
    conversationId: r.conversation_id,
    originConversationId: r.origin_conversation_id,
    question: r.question,
    why: r.why,
    options: parseJson<AskOption[]>(r.options, []),
    replyPolicy: replyPolicy(db, r.id) ? 'choice_only' : 'text_or_choice',
    status: r.status,
    nivel: r.nivel === 'ahora' ? 'ahora' : 'resumen',
    later: !!r.later_at,
    answer: parseJson<Ask['answer']>(r.answer, null),
    routine: !!r.routine,
    seen: !!(r.seen_at || r.replied_at),
    outcome: parseJson<AskOutcome | null>(r.outcome, null),
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

const askRow = (db: Db, askId: string) => db.get<AskRow>('SELECT * FROM asks WHERE id = ?', askId)

const replyPolicy = (db: Db, askId: string) => db.get<{ kind: 'manual_unlock' | 'private_entry' }>('SELECT kind FROM ask_reply_policy WHERE ask_id = ?', askId)?.kind
const privacyContext = (r: AskRow): AskPrivacyContext => ({ question: r.question, why: r.why, options: parseJson(r.options, []) })

export function assertSafeAsk(input: AskPrivacyContext): void {
  const kind = credentialSolicitation(input)
  if (kind) throw new UserError(kind === 'manual_unlock'
    ? 'No solicites la clave de la Mac. Pide que tu persona la desbloquee directamente en su pantalla y que confirme cuando esté lista; conserva el encargo. No intentes desbloquearla por otra vía.'
    : 'No solicites contraseñas ni códigos mediante preguntas o chat. Consulta primero vault_accounts y usa el Cofre. Si falta la cuenta, tu persona puede añadirla en Ajustes → Cofre; un código léelo en sus Mensajes o su correo, o pasa el control de la página o app. Pregunta sólo cómo prefiere continuar.', 422)
}

/**
 * Her words read for a secret. `asWritten` («Enviar tal cual»: her app held them as a password and she chose to send
 * them as she wrote them): not read for one, only for what is private by its shape alone (shared/as-written.ts).
 */
const secretAnswer = (text: string, asWritten: boolean) => (asWritten ? privateAsWritten(text) : isVaultSecretText(text))

/**
 * Her own words always answer, also a card about a sign-in or a password. What is held is a reply that is itself a
 * secret (a labelled one, or one shaped like a password, a code or a card on a card about them: she is told to say it
 * in a sentence if it is not one), and anything typed on a card that asked for one (an old client may still show that
 * wording; this survives replacing it). Sent as she wrote it, only the card is read, and what is private by its shape.
 */
function assertSafeAnswer(db: Db, r: AskRow, text: unknown, asWritten = false): void {
  if (typeof text !== 'string' || !text.trim()) return
  if (replyPolicy(db, r.id)) throw new UserError(say('attention.choiceOnlyAnswer'), 422)
  const context = privacyContext(r)
  if (secretAnswer(text, asWritten) || credentialSolicitation(context)) throw new UserError(say('attention.privateAnswer'), 422)
  if (!asWritten && hasCredentialSubject(context) && secretShapedReply(text, context)) throw new UserError(say('attention.secretShapedAnswer'), 422)
}

/** Ordinary chat is another possible reply surface, before its input reaches history or the run queue. */
export function assertSafeAskChatReply(db: Db, conversationId: string, text: string): void {
  if (!text.trim()) return
  for (const r of db.all<AskRow>("SELECT * FROM asks WHERE (conversation_id = ? OR origin_conversation_id = ?) AND status = 'open'", conversationId, conversationId)) {
    // A stale client can send any passphrase, even ordinary prose. Shape heuristics cannot make that safe.
    // The restriction ends with a current card button (including 'I cannot right now'); other chats are unaffected.
    if (replyPolicy(db, r.id) || credentialSolicitation(privacyContext(r))) throw new UserError(say('attention.choiceOnlyAnswer'), 422)
  }
}

/**
 * Her words written in the trunk, which shows every branch: a question that takes only its buttons, open in any of
 * them, is what she may be answering, so the trunk refuses them as that branch would (its card is on her trunk).
 */
export function assertSafeTrunkReply(db: Db, agentId: string, text: string): void {
  if (!text.trim()) return
  const open = db.all<{ id: string }>(
    `SELECT DISTINCT c.id FROM asks a JOIN conversations c ON c.id = a.conversation_id OR c.id = a.origin_conversation_id
     WHERE a.status = 'open' AND c.agent_id = ? AND c.kind = 'chat' AND c.incognito = 0`, agentId)
  for (const { id } of open) assertSafeAskChatReply(db, id, text)
}

/** Repairs only still-open credential solicitations. No answer, job, transcript or continuation is created. */
export function repairCredentialAsks(app: AttentionApp): { asks: string[]; notifications: string[] } {
  const changed: string[] = []
  const notices: string[] = []
  app.db.tx(() => {
    for (const r of app.db.all<AskRow>("SELECT * FROM asks WHERE status = 'open'")) {
      if (replyPolicy(app.db, r.id)) continue
      const kind = credentialSolicitation(privacyContext(r))
      if (!kind) continue
      const question = say(kind === 'manual_unlock' ? 'attention.unlockQuestion' : 'attention.privateQuestion')
      const why = say(kind === 'manual_unlock' ? 'attention.unlockWhy' : 'attention.privateWhy')
      // Never reuse o1/o2: a tap from an old client must not acquire a different meaning.
      const options: AskOption[] = [
        { id: 'private-v1-ready', label: say(kind === 'manual_unlock' ? 'attention.unlockReady' : 'attention.privateReady'), recommended: true, then: kind === 'manual_unlock'
          ? 'Tu persona confirma que desbloqueó la Mac directamente. Vuelve a observar su estado; continúa el encargo original sólo si está disponible. Nunca pidas ni escribas su clave de desbloqueo.'
          : 'Tu persona confirma que terminó la entrada privada. Comprueba la sesión o la cuenta del Cofre y retoma el encargo original; no solicites ni muestres el secreto.' },
        { id: 'private-v1-wait', label: say('attention.privateWait'), recommended: false, then: 'Tu persona no puede intervenir ahora. Conserva el encargo pendiente; avanza sólo las partes autorizadas que no requieren ese acceso. No solicites secretos ni repitas la pregunta.' },
      ]
      app.db.insert('ask_reply_policy', { ask_id: r.id, kind, created_at: now() })
      app.db.run('UPDATE asks SET question = ?, why = ?, options = ?, updated_at = ? WHERE id = ?', question, why, JSON.stringify(options), now(), r.id)
      // Retract stale notification buttons without ringing again; sanitize the associated stored notice/digest.
      for (const n of app.db.all<{ id: string; kind: string; title: string; body: string; data: string }>('SELECT id, kind, title, body, data FROM notifications WHERE id = ? OR instr(data, ?) > 0', r.notification_id, r.id)) {
        const data = parseJson<any>(n.data, {})
        const owns = data.ask?.id === r.id || n.id === r.notification_id
        const items = Array.isArray(data.items) ? data.items : []
        if (!owns && !items.some((i: any) => i.kind === 'ask' && i.id === r.id)) continue
        if (data.ask?.id === r.id) data.ask = noticeButtons(r.id, options, 'choice_only')
        for (const i of items) if (i.kind === 'ask' && i.id === r.id) i.title = question
        // A digest can carry this ask's buttons alongside unrelated news; keep that news and its heading.
        const direct = owns && n.kind !== 'digest'
        const title = direct ? question : n.title.split(r.question).join(question)
        const body = direct ? why : n.body.split(r.question).join(question)
        app.db.run('UPDATE notifications SET title = ?, body = ?, preview = ?, data = ?, read = 1, replaced_by = ? WHERE id = ?', title, body, lockScreenText(body), JSON.stringify(data), r.id, n.id)
        notices.push(n.id)
      }
      changed.push(r.id)
    }
  })
  if (notices.length) bus.publish({ type: 'notification.read', ids: notices })
  for (const askId of changed) publish(app.db, askId, 'ask.updated')
  return { asks: changed, notifications: notices }
}

/** What a question weighs: the reason it was asked to ring for, else its own words (subject, question, why, options). */
function askWeight(r: Pick<AskRow, 'why_now' | 'thread' | 'question' | 'why' | 'options' | 'agent_suggestion'>): Weight | null {
  // A proposed agent is never security or money, whatever its theme or line says.
  if (r.agent_suggestion) return null
  const labels = parseJson<AskOption[]>(r.options, []).map((o) => o.label)
  return reasonWeight(r.why_now) ?? weightOf(r.thread, r.question, r.why, ...labels)
}

/**
 * What a notice weighs: the reason it was triaged (or held) with, else its subject and title — what it is about. Its
 * body alone may only mention something weighty in passing («…además, hubo un intento de inicio de sesión»): the
 * notice is not about it.
 */
function noticeWeight(r: { why?: string | null; thread?: string | null; title: string; body: string; data?: string | null }): Weight | null {
  const asked = r.why ?? parseJson<{ retry?: { why?: string } }>(r.data ?? null, {}).retry?.why
  return reasonWeight(asked) ?? weightOf(r.thread, r.title)
}

// ── Her quiet hours: what may wake her, judged on what the question says ────────────────────────────────

/** An option that leaves it for later («Lo reviso al despertar», «Mañana»): nothing that needs her now. */
const DEFERS = either(
  /\b(al despertar|cuando (te )?(despiertes|despierte|levantes|levante)|por la manana|manana|mas tarde|luego|a primera hora|despues|en el resumen|esperar|espera|recuerdamelo|recordarmelo|recordarselo|recuerdaselo|avisame (luego|despues|mas tarde|a las|al despertar|por la manana)|vuelve a mirar|mira(lo)? (luego|despues|mas tarde|en \d))\b/,
  /\b(when you (wake|get up|are up)|(in|by) the morning|tomorrow|later|first thing|afterwards|in the (summary|digest)|wait|waiting|remind me|check (later|again|in \d)|look (again|later))\b/,
)
/** Plain text that keeps the marks between words: a wait across a dash or a colon is not denied by what comes before it. */
const plainWords = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ')
/**
 * Putting it off, denied by the option itself, with what it would have waited for up to the end of its phrase («No
 * esperes a mañana: …», «No puede esperar», «No lo dejes para luego», «Don't wait until morning», «Don't leave it for
 * later», «No need to wait»): the denial bears on the verb that puts it off, directly or through one that carries it,
 * with no mark between. «No es urgente - espera» denies the hurry, and waits; «No dejes de mirarlo mañana» waits too.
 */
const DENIED_WAIT = new RegExp(
  either(
    /\b((no|nunca|jamas)( (se|lo|la|le|te|me|nos))?( (puede|puedes|podemos|pueden|podria|podrias|debe|debes|debemos|deben|deberia|deberias|deberiamos|conviene|hay que|hace falta|merece la pena|vale la pena|tiene sentido|tienes que|tiene que|tenemos que|es necesario|necesitas|necesita|necesitamos|quiero|quieres|quiere|queremos))? (esperar|esperes|espere|esperemos|esperen|(dejar|dejarlo|dejarla|dejes|deje|dejemos|dejen)( (lo|la|esto|eso))? para|aplazar|aplaces|aplace|aplacemos|posponer|pospongas|posponga|pospongamos|retrasar|retrases|retrase|retrasemos)|sin (esperar|aplazar|posponer|retrasar))\b[^.,;:!?()[\]{}"«»“”—–-]*/,
    /\b((don['’]?t|do not|never|can['’]?t|cannot|can not|won['’]?t|will not|shouldn['’]?t|should not|mustn['’]?t|must not|better not|not)( (need|have|want|got) to)? (wait(ing)?|leave (it |this |that )?(for|until|till)|put (it |this |that )?off|postpone|delay|hold off)|no need to wait|without (waiting|delay)|no waiting)\b[^.,;:!?()[\]{}"«»“”—–-]*/,
  ).source,
  'g',
)
/**
 * Her waking named: the morning, tomorrow, when she wakes up, «sleep on it». An option that names it leaves the act
 * for then, whatever else it says.
 */
const WHEN_SHE_WAKES = either(
  /\b(manana|al despertar|cuando (te )?(despiertes|despierte|levantes|levante)|a primera hora|con la almohada)\b/,
  /\b(tomorrow|(until|till|by|the) morning|when you (wake|get up|are up)|first thing|sleep on it)\b/,
)
/**
 * Her sleep: «duerme», «vuelve a dormir», «no hace falta que esperes despierta», «go back to sleep», «don't wait up»
 * (staying up denied; «Stay awake: …» asks the opposite). It leaves the act for her waking only when it is all the
 * option says: «Bloquéala y vuelve a dormir» or «Duerme: yo la bloqueo ahora» act now, and wake her.
 */
const SLEEP = new RegExp(
  either(
    /\b(no( te| me)?( (hace falta|hay que|tienes que|necesitas|es necesario))?( que)? (esperar|esperes|espere|esperarme|esperarla|quedarte|quedes|quedarse)( me| la)? despiert[ao]s?|((vuelve|vete|vuelvete|ve) )?a dormir|duerme(te)?)\b/,
    /\b((don['’]?t|do not|never|not|no need to)( (have|need) to)? (wait|stay|sit) (up|awake)( for (it|me|this|that))?|(go|get) (back )?to (sleep|bed)|get some sleep|sleep)\b/,
  ).source,
  'g',
)
/** Words that do nothing by themselves: what joins, points or soothes («y», «tranquila», «for it»). */
const DOES_NOTHING = /^(y|e|o|u|pero|que|de|del|a|al|el|la|lo|le|los|las|les|me|te|se|nos|por|para|con|en|ya|yo|tu|mi|eso|esto|bien|vale|tranquila|tranquilo|tranquilas|tranquilos|ok|okay|and|or|but|then|just|so|to|the|an|it|this|that|for|of|in|on|at|with|you|i|fine|calm|relax)$/
/** Whether an option (on plain text) leaves it for her waking: it names her waking, or only tells her to sleep. */
function leavesItForWaking(text: string): boolean {
  if (WHEN_SHE_WAKES.test(text)) return true
  SLEEP.lastIndex = 0
  if (!SLEEP.test(text)) return false
  const rest = text.replace(SLEEP, ' ')
  return rest.split(/[^\p{L}\p{N}]+/u).every((w) => !w || DOES_NOTHING.test(w)) || PASSIVE.test(rest)
}
/** After a denied wait, a mark and then words: what is done now («No esperes a mañana: bloquéala»). */
const THEN_ACTS = /[.,;:!?()[\]{}"«»“”—–-][^\p{L}\p{N}]*[\p{L}\p{N}]/uy
/**
 * What an option says but the waits it denies before a mark and what is done now: «don't wait: <an act now>» is the one
 * shape whose denied wait does not leave it for her waking, even when the wait it denies named the morning.
 */
function besideActs(label: string): string {
  const words = plainWords(label)
  let out = ''
  let from = 0
  for (const m of words.matchAll(DENIED_WAIT)) {
    THEN_ACTS.lastIndex = m.index + m[0].length
    if (!THEN_ACTS.test(words)) continue
    out += `${words.slice(from, m.index)} `
    from = m.index + m[0].length
  }
  return out + words.slice(from)
}
/** A time on the clock as written («a las 8», «at 2:41 am», «02:41», «8h30», «a las 2 de la tarde»), on plain words. */
const CLOCK = /(?:\b(?:a las?|at) (\d{1,2})(?:[:.h](\d\d))?h?|(?<![\d.,:])(\d{1,2})[:h](\d\d))(?!\d)(?: ?(am|pm|a\.m\.|p\.m\.|de la (?:manana|madrugada|tarde|noche)|in the (?:morning|afternoon|evening)|at night)(?![a-z]))?/g

/**
 * The clock times a text gives, as minutes of the day: as written on a 24-hour clock, unless it says morning or
 * afternoon. `bare`: also a time with no «a las» or «at» before it («02:41»), which tells but puts nothing off.
 */
function clockTimes(text: string, bare = true): number[] {
  const out: number[] = []
  for (const m of text.matchAll(CLOCK)) {
    if (!bare && m[3] !== undefined) continue
    let h = Number(m[1] ?? m[3])
    const min = Number(m[2] ?? m[4] ?? 0)
    const said = m[5] ?? ''
    if (h > 24 || min > 59) continue
    if (/^(pm|p\.m\.|de la tarde|in the (afternoon|evening))$/.test(said)) h = (h % 12) + 12
    else if (/noche|night/.test(said)) h = h === 12 ? 0 : h >= 6 ? h + 12 : h
    else if (said) h %= 12
    out.push((h % 24) * 60 + min)
  }
  return out
}
const DEFERS_START = either(
  /^(al despertar|cuando (te )?(despiertes|levantes)|manana|a primera hora|mas tarde|luego|en el resumen|esperar|espera|(creo|pongo|dejo|programo|te pongo|te dejo|le pongo|le dejo) (un |una )?(recordatorio|aviso|alarma)|te lo recuerdo|se lo recuerdo|vuelvo a mirar)\b/,
  /^((i will|i'll|i’ll|i) )?(when you (wake|get up)|tomorrow|first thing|later|in the (summary|digest)|wait|(set|create|put|leave|schedule|add)( you)? (a |an )?(reminder|alert|alarm|notice)|remind you|(look|check) again)\b/,
)
const PASSIVE = either(
  /\b(no (hagas|hago|hacer|haremos|hare) nada|nada mas|lo dejo (estar|asi)|ignor\w+|sin hacer nada)\b/,
  /\b(do nothing|do not do anything|nothing (more|else)|no (further )?action|leave it( as is| alone)?|ignore\w*|without doing anything)\b/,
)
/**
 * What each reason to wake her must be about, in the question's own words: something that already happened (a
 * password changed, two-step verification removed, money that moved, someone inside her account), never the advice
 * of a mail («te recomendamos cambiar la contraseña»).
 */
const NIGHT_EVIDENCE: Record<NightReason, RegExp> = {
  contraseña_cambiada: either(
    /\b(contrasena|password|clave)( \S+){0,3} (cambiad[oa]|restablecid[oa]|modificad[oa]|changed|reset)\b|\b(acaban de|han|ha|se|alguien) (cambiar|restablecer|cambiado|restablecido|modificado|cambio|restablecio)( \S+){0,3} (contrasena|password|clave)\b|\bnueva (contrasena|password|clave) (en|para) (tu|su)\b/,
    /\b(password|passcode)( \S+){0,3} (changed|reset|updated|modified)\b|\b(someone|somebody|anyone|they|we|it) (just |recently |successfully )?(changed|reset|updated|modified)( \S+){0,3} (password|passcode)\b|\b(has|have) (just |recently |successfully |been )*(changed|reset|updated|modified)( \S+){0,3} (password|passcode)\b|\bnew (password|passcode) (on|for) (your|the)\b/,
  ),
  verificacion_quitada: either(
    /\b(desactivad[oa]|quitad[oa]|eliminad[oa]|desactivo|quito|elimino|desactivaron|quitaron|eliminaron|turned off|disabled)( \S+){0,4} (verificacion|dos pasos|2 pasos|2fa|doble factor|autenticacion)\b|\b(verificacion|dos pasos|2 pasos|2fa|doble factor|autenticacion)( \S+){0,4} (desactivad[oa]|quitad[oa]|eliminad[oa]|disabled)\b/,
    /\b(turned off|disabled|removed|deactivated|switched off|deleted)( \S+){0,4} (verification|(two|2) ?step|(two|2) ?factor|2fa|mfa|authenticat\w*)\b|\b(verification|(two|2) ?step|(two|2) ?factor|2fa|mfa|authenticat\w*)( \S+){0,4} (turned off|disabled|removed|deactivated|switched off|deleted)\b/,
  ),
  dinero_movido: MONEY_AMOUNT,
  cuenta_tomada: either(
    /\b(cuenta (tomada|robada|secuestrada|hackeada|comprometida)|han entrado|entraron en|alguien (entro|accedio|inicio sesion)|sesion iniciada|iniciaron sesion|ya no (puedes|puede) entrar|cambiaron (tu|su) correo de recuperacion)\b/,
    /\b(account (was |has been |is )?(taken over|hacked|compromised|hijacked|stolen)|(taken over|hacked|compromised|hijacked|stolen) (your |the |my )?account|someone (just |has |may have )?(signed|logged|accessed|entered|got into|broke into|gained access)|(signed|logged) in (to|on|from|at)\b[^.\n]{0,80}\b(new|unknown|unrecogni[sz]ed|unfamiliar|different|another)|recovery (email|phone|address|number|options?) (was |has been )?(changed|removed|updated)|(changed|removed|updated) (your |the )?recovery|(can['’]?t|cannot|can not|unable to) (sign|log) in( anymore)?|locked (you )?out)\b/,
  ),
}

/**
 * Whether a question asked to wake her (urgente_de_noche) really cannot wait, from what it says, not from the reason
 * the model picked: its recommended option must act now (not «Lo reviso al despertar»), some option must do
 * something, and its words must be about that reason. One urgent reason never carries another subject into a ring
 * (a blocked sign-in folded into a card charge): that is refused, so each is asked on its own. Returns why it waits,
 * or null when it may ring; throws when it mixes subjects. `when`: the moment it is asked and her quiet hours (without
 * a moment, as at their end: the whole night has passed).
 */
export function nightJustified(night: NightReason, question: string, why: string, options: Pick<AskOption, 'label' | 'then' | 'recommended'>[], when: { at?: Date; quiet?: QuietHours } = {}): string | null {
  const text = plainText(`${question}\n${why}\n${options.map((o) => o.label).join('\n')}`)
  const security = night !== 'dinero_movido'
  // Another subject in the same ring: money with a sign-in, or an account with a charge.
  const other = security ? MONEY_AMOUNT.test(text) && MONEY_WORDS.test(text) : SECURITY_WORDS.test(text)
  if (other) {
    throw new UserError(
      security
        ? 'De noche, una pregunta por asunto: lo de la cuenta puede sonar, pero el cargo va en otra pregunta (ask_person, nivel resumen: le llega al despertar). Vuelve a preguntar solo por la cuenta.'
        : 'De noche, una pregunta por asunto: lo del dinero puede sonar (urgente_de_noche dinero_movido), pero lo de la cuenta o el inicio de sesión va en otra pregunta (ask_person, nivel resumen: le llega al despertar). Vuelve a preguntar solo por el cargo.',
    )
  }
  const rec = options.find((o) => o.recommended) ?? options[0]
  // A clock time in an option puts it off only when it is to come: one gone tonight (since her quiet hours began) or one
  // the question gives tells when something happened («Bloquear (cargo a las 2:41)»).
  const quiet = when.quiet ?? DEFAULT_QUIET
  const sinceQuiet = (m: number) => (m - toMinutes(quiet.start) + 1440) % 1440
  const passed = Math.min(when.at ? sinceQuiet(when.at.getHours() * 60 + when.at.getMinutes()) : Infinity, sinceQuiet(toMinutes(quiet.end)))
  const told = new Set(clockTimes(plainWords(`${question}\n${why}`)))
  const happened = (m: number) => told.has(m) || sinceQuiet(m) <= passed
  // What an option says, but what it denies («Don't leave it for later: freeze card» neither defers nor leaves it). Her
  // waking named defers whatever else it says («No esperes nada hasta mañana»), and so does her sleep when it is all
  // the option says («Don't wait up»); not where a denied wait is followed by what is done now («No esperes a mañana:
  // bloquéala»), nor where the option acts and then sends her back to sleep («Bloquéala y vuelve a dormir»).
  const says = (o: Pick<AskOption, 'label'>) => plainWords(o.label).replace(DENIED_WAIT, ' ')
  const defers = (o: Pick<AskOption, 'label' | 'then'>) => leavesItForWaking(plainText(besideActs(o.label))) || DEFERS.test(plainText(says(o))) || clockTimes(says(o), false).some((m) => !happened(m)) || DEFERS_START.test(plainText(o.then).trim())
  const acts = (o: Pick<AskOption, 'label' | 'then'>) => !defers(o) && !PASSIVE.test(plainText(`${says(o)} ${o.then}`))
  if (rec && defers(rec)) return 'la opción recomendada lo deja para cuando despierte: entonces puede esperar'
  if (!options.some(acts)) return 'ninguna opción hace nada ahora: puede esperar a que despierte'
  if (!NIGHT_EVIDENCE[night].test(text)) return security ? 'no dice que algo de su cuenta ya cambiara (un intento bloqueado espera a que despierte)' : 'no dice qué dinero se movió'
  if (!security) {
    // Money wakes her only as a bank's fraud alert would: a sizable charge she seems not to have made.
    if (Math.max(0, ...amountsIn(text)) < NIGHT_MONEY_MIN) return `un cargo de menos de ${NIGHT_MONEY_MIN} puede esperar a que despierte`
    if (!UNRECOGNIZED.test(`${text} ${plainText(options.map((o) => o.then ?? '').join(' '))}`)) return 'no dice que ella no lo reconozca (una compra suya o un recibo esperan a que despierte)'
  }
  return null
}

/** Money wakes her at night only from this amount up (in the charge's own currency: €, $ or £ alike). */
export const NIGHT_MONEY_MIN = 100
/** A charge she seems not to have made: she doesn't recognize it, it looks like fraud, or the answer is to block the card. */
const UNRECOGNIZED = either(
  /\b(no (lo |la )?(reconoc|reconoz)\w*|(lo |la )?reconoces|no (es|son) (mia|mio|mias|mios|tuya|tuyo)|no fui yo|no (lo )?(hiciste|hizo|fuiste|fue (ella|usted|tu))|sospechos\w*|fraude\w*|fraudulent\w*|no autorizad[oa]s?|desconocid[oa]s?|bloque\w* (la |tu |su )?tarjeta|congel\w* (la |tu |su )?tarjeta|cancel\w* (la |tu |su )?tarjeta)\b/,
  /\b((do not|don['’]?t|did not|didn['’]?t|cannot|can['’]?t|not) (\w+ )?recogni[sz]e\w*|recogni[sz]e (it|this|that|them)\b|(is not|isn['’]?t|was not|wasn['’]?t) (mine|me|you|yours|authori[sz]ed)|(i|you|we) (did not|didn['’]?t) (make|do|authori[sz]e|approve|place|initiate|request)|suspicious|fraud\w*|unauthori[sz]ed|unrecogni[sz]ed|unfamiliar|unknown|not mine|(block|freeze|froze|frozen|cancel|lock)\w* (the |your |my )?card|dispute\w* (the |this |that )?(charge|transaction|payment))\b/,
)

/** The amounts written in a text («389 €», «1.234,56 EUR», «$1,299.00»), as numbers. */
export function amountsIn(text: string): number[] {
  const out: number[] = []
  const re = /(\d[\d.,]{0,24})\s?(?:€|eur\b|euros\b|usd\b|dolares\b|dollars?\b|\$|£)|[€$£]\s?(\d[\d.,]{0,24})/g
  for (const m of text.matchAll(re)) {
    let n = (m[1] ?? m[2] ?? '').replace(/[.,]$/, '')
    const lastDot = n.lastIndexOf('.')
    const lastComma = n.lastIndexOf(',')
    const dec = Math.max(lastDot, lastComma)
    // The last separator is decimal only when two digits (or one) follow it; otherwise every separator groups thousands.
    if (dec >= 0 && n.length - dec - 1 <= 2) n = n.slice(0, dec).replace(/[.,]/g, '') + '.' + n.slice(dec + 1)
    else n = n.replace(/[.,]/g, '')
    const v = Number(n)
    if (Number.isFinite(v)) out.push(v)
  }
  return out
}

export function getAsk(db: Db, askId: string): Ask {
  const r = askRow(db, askId)
  if (!r) throw new UserError('Pregunta no encontrada', 404)
  return toAsk(r, db)
}

export function listAsks(db: Db, status = 'open', conversationId?: string): Ask[] {
  const where: string[] = []
  const params: string[] = []
  if (status !== 'all') {
    if (!ASK_STATUSES.includes(status as AskStatus)) throw new UserError('Estado de pregunta inválido')
    where.push('status = ?')
    params.push(status)
  }
  if (conversationId) {
    where.push('conversation_id = ?')
    params.push(conversationId)
  }
  return db.all<AskRow>(`SELECT * FROM asks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 100`, ...params).map((r) => toAsk(r, db))
}

function publish(db: Db, askId: string, type: 'ask.created' | 'ask.updated') {
  const ask = getAsk(db, askId)
  bus.publish({ type, ask })
  return ask
}

/** A question something else closed (a forget: memory/forget.ts): every screen is told how it is now. */
export function announceAsk(db: Db, askId: string) {
  if (askRow(db, askId)) publish(db, askId, 'ask.updated')
}

/** Same subject: the same thread, or nearly the same question. */
function sameSubject(a: { thread: string; question: string }, b: { thread: string; question: string }): boolean {
  if (a.thread === b.thread) return true
  const x = terms(a.question)
  const y = terms(b.question)
  return x.length >= 2 && y.length >= 2 && Math.max(containedIn(x, y), containedIn(y, x)) >= 0.8
}

const shortDay = (iso: string) => new Date(iso).toLocaleDateString(language().locale, { weekday: 'long', day: 'numeric', month: 'long' })
const hhmm = (d: Date) => d.toLocaleTimeString(language().locale, { hour: '2-digit', minute: '2-digit' })

export interface NewAsk {
  agentId: string
  /** Where the agent asked from. */
  originConversationId: string | null
  /** The chat the card belongs to (the origin when it is a chat, else the agent's current one). */
  conversationId: string | null
  question: unknown
  why?: unknown
  options: unknown
  /** 1 = the first option. */
  recommended?: unknown
  expiresInHours?: unknown
  nivel?: unknown
  porQueAhora?: unknown
  asunto?: unknown
  /** urgente_de_noche: why this security question cannot wait for her waking up. */
  night?: unknown
  tainted: boolean
  origin: Origin
  /** She asked for it (her chat, a routine of hers): it rings when it asks to, as her alarms do. */
  hers?: boolean
  /** She is in that chat right now: the card is enough, no notice. */
  foreground: boolean
  routine?: RoutineSpec
  /** The proposal of an agent it asks about (agent_suggestions): «never again» is that table's, not the question's. */
  agentSuggestion?: string
  at?: Date
}

/** The buttons a notice carries for a question: its options, then «Más tarde». */
function noticeButtons(askId: string, options: AskOption[], replyPolicy: Ask['replyPolicy'] = 'text_or_choice'): NoticeAsk {
  return { id: askId, ...(replyPolicy === 'choice_only' ? { replyPolicy } : {}), options: [...options.map((o) => ({ id: o.id, label: o.label, ...(o.recommended ? { recommended: true } : {}) })), { id: LATER.id, label: LATER.label }] }
}

/** Validates and stores a question, supersedes older ones on its subject, and delivers it. */
export function createAsk(app: AttentionApp & Pick<App, 'agents'>, input: NewAsk) {
  return createAskInner(app, input)
}

/** Finance may ask about a new scope only after an explicit, durable review retired earlier answers. */
export function createFinanceAsk(app: AttentionApp & Pick<App, 'agents'>, input: NewAsk) {
  return app.db.tx(() => {
    const review = app.db.get<{ ask_id: string | null; agent_id: string; conversation_id: string }>('SELECT ask_id,agent_id,conversation_id FROM banking_reviews WHERE id = ?', app.db.setting<string>('banking.review.current', ''))
    if (!review || review.ask_id || review.agent_id !== input.agentId || review.conversation_id !== input.conversationId) throw new UserError('La aclaración no pertenece a esta revisión financiera.', 409)
    const reviewed = new Set<string>()
    for (const receipt of app.db.all<{ ask_id: string; answer_at: string }>('SELECT ask_id,answer_at FROM banking_review_answer_receipts WHERE agent_id = ? AND conversation_id = ?', input.agentId, input.conversationId)) {
      const parent = app.db.get<AskRow>('SELECT * FROM asks WHERE id = ?', receipt.ask_id)
      if (!parent || parent.status !== 'answered' || parent.agent_id !== input.agentId || parent.conversation_id !== input.conversationId || parseJson<Ask['answer']>(parent.answer, null)?.at !== receipt.answer_at || replyPolicy(app.db, parent.id)) continue
      for (const ancestor of answeredChain(app.db, parent)) reviewed.add(ancestor)
    }
    return createAskInner(app, input, reviewed)
  })
}

function answeredChain(db: Db, parent: AskRow) {
  const ancestors = new Set<string>([parent.id])
  let cursor = parent.id
  for (;;) {
    const link = db.get<{ previous_ask_id: string | null; answer_at: string }>('SELECT previous_ask_id,answer_at FROM ask_followups WHERE ask_id = ?', cursor)
    if (!link?.previous_ask_id || ancestors.has(link.previous_ask_id)) break
    const ancestor = db.get<AskRow>('SELECT * FROM asks WHERE id = ?', link.previous_ask_id)
    if (!ancestor || ancestor.status !== 'answered' || ancestor.agent_id !== parent.agent_id || ancestor.conversation_id !== parent.conversation_id || ancestor.thread !== parent.thread || parseJson<Ask['answer']>(ancestor.answer, null)?.at !== link.answer_at || replyPolicy(db, ancestor.id)) throw new UserError('La cadena de aclaraciones cambió.', 409)
    ancestors.add(ancestor.id); cursor = ancestor.id
  }
  return ancestors
}

/** Internal continuation after a coordinator has consumed an answer's resolved scope. Never a tool option. */
export function continueFinanceAsk(app: AttentionApp & Pick<App, 'agents'>, input: NewAsk, previous: { askId: string; answerAt: string }) {
  return app.db.tx(() => {
    const parent = app.db.get<AskRow>('SELECT * FROM asks WHERE id = ?', previous.askId)
    const answer = parent && parseJson<Ask['answer']>(parent.answer, null)
    const thread = threadKey(input.asunto, clip(input.question, 200))
    const review = app.db.get<{ ask_id: string; agent_id: string; conversation_id: string }>('SELECT ask_id,agent_id,conversation_id FROM banking_reviews WHERE id = ?', app.db.setting<string>('banking.review.current', ''))
    if (!review || review.ask_id !== previous.askId || review.agent_id !== input.agentId || review.conversation_id !== input.conversationId || replyPolicy(app.db, previous.askId)) throw new UserError('La aclaración no pertenece a esta revisión financiera.', 409)
    if (!parent || parent.status !== 'answered' || !answer || answer.at !== previous.answerAt || parent.agent_id !== input.agentId || !input.conversationId || parent.conversation_id !== input.conversationId || parent.thread !== thread
      || app.db.get('SELECT 1 FROM ask_followups WHERE previous_ask_id = ?', parent.id)) throw new UserError('La aclaración anterior cambió. Lee su respuesta vigente antes de continuar.', 409)
    const ancestors = answeredChain(app.db, parent)
    const result = createAskInner(app, input, ancestors)
    app.db.run('INSERT INTO ask_followups (ask_id,previous_ask_id,answer_at) VALUES (?,?,?)', result.ask.id, parent.id, previous.answerAt)
    return result
  })
}

function createAskInner(app: AttentionApp & Pick<App, 'agents'>, input: NewAsk, answeredAncestors = new Set<string>()): { ask: Ask; delivered: 'chat' | 'ahora' | 'resumen'; held: string | null; nightHeld?: string } {
  assertSafeAsk(input)
  const at = input.at ?? new Date()
  const question = clip(input.question, 200)
  if (!question) throw new UserError('Falta la pregunta')
  const why = clip(input.why, 300)
  const raw = Array.isArray(input.options) ? input.options : []
  if (raw.length < 2 || raw.length > 4) throw new UserError('Da entre 2 y 4 opciones (Faro añade «Más tarde»)')
  const seen = new Set<string>()
  const schedules = new Set<string>()
  let options = raw.map((o: any, n: number) => {
    const label = clip(o?.etiqueta ?? o?.label, 40)
    const then = clip(o?.entonces ?? o?.then, 1000)
    if (!label) throw new UserError(`La opción ${n + 1} no tiene etiqueta`)
    if (!then) throw new UserError(`Di qué harás si elige «${label}» (entonces)`)
    if (sayAll('attention.later').some((l) => normalize(label) === normalize(l))) throw new UserError('«Más tarde» lo añade Faro: no lo pongas tú')
    if (seen.has(normalize(label))) throw new UserError(`Hay dos opciones «${label}»`)
    seen.add(normalize(label))
    if (/https?:\/\/|\bwww\./i.test(label)) throw new UserError('Una opción no lleva enlaces: di la acción en palabras')
    // A link read in an email or a page is how phishing gets a tap: after untrusted content, no links at all.
    if (input.tainted && /https?:\/\//i.test(then)) throw new UserError('No ofrezcas enlaces que vengan de un correo o una web: describe la acción segura (p. ej. abrir la web oficial escribiendo su dirección)')
    // A routine proposal: what a button schedules is its own `rutina`, never read from its words.
    const schedule = input.routine ? routineChoice(o?.rutina) : undefined
    if (schedule && schedules.has(schedule)) throw new UserError(`Dos opciones programan lo mismo (rutina ${o.rutina}): deja una.`)
    if (schedule) schedules.add(schedule)
    return { label, then, recommended: false, ...(schedule ? { id: `routine-${schedule}` } : input.agentSuggestion ? { id: ['agent-create', 'agent-no'][n] } : {}) }
  })
  if (input.routine && !schedules.has('daily') && !schedules.has('weekdays')) throw new UserError('Ninguna opción programa la rutina: una al menos lleva rutina cada_dia o entre_semana.')
  // The reason rings with the notice and is kept with the question and shown as «Por qué sonó»: no secret in it either.
  const secret = detectSecret(`${question}\n${why}\n${clip(input.porQueAhora, 300)}\n${options.map((o) => `${o.label}\n${o.then}`).join('\n')}`)
  if (secret) throw new UserError(`La pregunta lleva ${secret}; no la envío. Pregunta sin ese dato.`)
  // The recommended one goes first.
  const rec = Number(input.recommended)
  if (Number.isInteger(rec) && rec >= 1 && rec <= options.length) {
    const [chosen] = options.splice(rec - 1, 1)
    options = [{ ...chosen!, recommended: true }, ...options]
  }
  const withIds: AskOption[] = options.map((o, n) => ({ ...o, id: o.id ?? `o${n + 1}` }))

  // Never the same question again: not one she answered lately, not one she saw (or wrote about) and let expire.
  // One she never saw was not ignored: it may be asked again.
  const thread = threadKey(input.asunto, question)
  const since = new Date(at.getTime() - IGNORED_DAYS * 86_400_000).toISOString()
  // A proposed agent has its own «never again», by theme (agent_suggestions): its questions all read alike.
  for (const r of input.agentSuggestion ? [] : app.db.all<AskRow>("SELECT * FROM asks WHERE created_at >= ? AND status IN ('expired', 'answered') AND agent_suggestion IS NULL ORDER BY created_at DESC", since)) {
    if (!sameSubject(r, { thread, question })) continue
    if (r.status === 'answered' && answeredAncestors.has(r.id)) continue
    if (r.status === 'expired') {
      // She wrote in that chat while it was open: not ignored (read what she wrote there before asking again).
      if (r.seen_at && !r.replied_at) throw new UserError(`Ya se lo preguntaste el ${shortDay(r.created_at)}, lo vio y no respondió: no lo repitas. Decide tú lo prudente, o déjalo para el resumen con notify_user.`)
      continue
    }
    const answered = parseJson<Ask['answer']>(r.answer, null)
    if (answered && Date.parse(answered.at) >= at.getTime() - ANSWERED_DAYS * 86_400_000) throw new UserError(`Ya te respondió «${answered.label}» el ${shortDay(answered.at)}: actúa según eso, no se lo vuelvas a preguntar.`)
  }

  // In her quiet hours a reason to wake her counts only if the question itself bears it out (nightJustified): what
  // defers to the morning, does nothing now or is about something else waits for her waking up.
  let night = NIGHT_REASONS.includes(input.night as NightReason) ? (input.night as NightReason) : undefined
  let nightHeld: string | undefined
  let nightEmergency = false
  if (night && !input.foreground && input.nivel === 'ahora' && isQuiet(rhythm(app.db, at).quiet, at)) {
    nightHeld = nightJustified(night, question, why, withIds, { at, quiet: rhythm(app.db, at).quiet }) ?? undefined
    if (nightHeld) night = undefined
    else nightEmergency = true
  }

  const askId = id('ask')
  let delivered: 'chat' | 'ahora' | 'resumen' = 'resumen'
  let held: string | null = null
  let wanted: string | null = null
  let notification: Notification | undefined
  if (input.foreground) delivered = 'chat'
  else {
    const t = triage(app.db, { nivel: input.nivel === 'ahora' ? 'ahora' : 'resumen', porQueAhora: input.porQueAhora, origin: input.origin, at, night: nightEmergency ? night : undefined, hers: nightHeld ? false : input.hers, tainted: input.tainted, conversationId: input.originConversationId })
    held = t.held
    wanted = t.nivel === 'ahora' ? (t.why ?? '') : t.asked
    if (t.nivel === 'ahora') {
      notification = app.notifications.send({
        agentId: input.agentId,
        title: question,
        body: why || withIds.map((o) => o.label).join(' · '),
        urgency: urgencyOf(true, nightEmergency),
        conversationId: input.conversationId,
        kind: 'ask',
        tainted: input.tainted,
        from: input.originConversationId,
        nivel: 'ahora',
        why: t.why,
        thread,
        free: freeRing(input.hers, input.tainted) || nightEmergency,
        hers: input.hers,
        ask: noticeButtons(askId, withIds),
      })
      delivered = notification.alert ? 'ahora' : 'resumen'
      held = notification.held
    }
  }
  const hours = Number(input.expiresInHours)
  const ttl = Number.isFinite(hours) && hours > 0 ? Math.min(168, Math.max(1, hours)) : delivered === 'resumen' ? 36 : 12
  const ts = at.toISOString()
  app.db.insert('asks', {
    id: askId,
    agent_id: input.agentId,
    conversation_id: input.conversationId,
    origin_conversation_id: input.originConversationId,
    thread,
    question,
    why,
    options: JSON.stringify(withIds),
    nivel: delivered === 'resumen' ? 'resumen' : 'ahora',
    reason: held,
    status: 'open',
    notification_id: notification?.id ?? null,
    routine: input.routine ? JSON.stringify(input.routine) : null,
    agent_suggestion: input.agentSuggestion ?? null,
    tainted: input.tainted ? 1 : 0,
    hers: input.hers ? 1 : 0,
    origin: input.origin,
    why_now: wanted,
    night: night ?? null,
    // The card in the chat she is looking at is shown to her.
    seen_at: delivered === 'chat' ? ts : null,
    expires_at: new Date(at.getTime() + ttl * HOUR_MS).toISOString(),
    created_at: ts,
    updated_at: ts,
  })
  // One live question per subject: the older ones on it (same thread, or nearly the same question) are withdrawn,
  // and so are the notices on it.
  supersede(app, thread, notification?.id ?? askId)
  if (!input.agentSuggestion) for (const r of app.db.all<AskRow>("SELECT * FROM asks WHERE status = 'open' AND id != ? AND agent_suggestion IS NULL", askId)) if (sameSubject(r, { thread, question })) withdrawAsk(app, r.id)
  return { ask: publish(app.db, askId, 'ask.created'), delivered, held, ...(nightHeld ? { nightHeld } : {}) }
}

const NEWS = 'Novedad ('

/** The why an agent gave its question, without the news other notices added to it since (addNews). */
export const ownWhy = (why: string) => why.split('\n').filter((line) => !line.startsWith(NEWS)).join(' ')

/** News on a subject with an open question: they go into its card (the latest first), not into a notice of their own. */
function addNews(app: AttentionApp, r: AskRow, title: string, body: string, at: Date, tainted = false) {
  const line = `${NEWS}${hhmm(at)}): ${clip(title, 90)}${body.trim() ? `. ${clip(body, 160)}` : ''}`
  const why = `${line}\n${r.why}`.slice(0, 600)
  assertSafeAsk({ ...privacyContext(r), why })
  app.db.run('UPDATE asks SET why = ?, tainted = CASE WHEN ? THEN 1 ELSE tainted END, updated_at = ? WHERE id = ?', why, tainted ? 1 : 0, now(), r.id)
  publish(app.db, r.id, 'ask.updated')
}

/**
 * Makes an open question ring now (a held one whose moment came, or news that cannot wait): a notice with its
 * buttons replaces its earlier one. `why`: the reason it rings for, in the agent's words ('' for none). Null when the
 * day's count held it at the last moment (only what is not `free`: a turn that read outside content). `by`: the
 * conversation whose news made it ring, whose day's count it spends (none: the one that asked); `byClean`: that news
 * came from a turn that read nothing from outside, and spends no day's count.
 */
function ringAsk(app: AttentionApp, r: AskRow, why: string, opts: { redelivered?: boolean; free?: boolean; hers?: boolean; tainted?: boolean; deterministic?: boolean; by?: string | null; byClean?: boolean } = {}): Notification | null {
  if (r.status !== 'open') return null
  if (!opts.free && app.notifications.sentToday() >= app.notifications.budget()) return null
  const options = parseJson<AskOption[]>(r.options, [])
  const n = app.notifications.send({
    agentId: r.agent_id,
    title: r.question,
    body: r.why || options.map((o) => o.label).join(' · '),
    urgency: urgencyOf(true),
    conversationId: r.conversation_id,
    kind: 'ask',
    tainted: !!r.tainted || !!opts.tainted,
    from: r.origin_conversation_id,
    by: opts.by,
    byClean: opts.byClean,
    nivel: 'ahora',
    why: why || null,
    thread: r.thread,
    free: opts.free,
    hers: opts.hers,
    deterministic: opts.deterministic,
    // A scoped vault change needs its full review. A short notification must only open that review.
    // …and a proposed agent is created only from its card, never from a lock screen.
    ...(!hasVaultEditProposal(app.db, r.id) && !r.agent_suggestion ? { ask: noticeButtons(r.id, options, replyPolicy(app.db, r.id) ? 'choice_only' : 'text_or_choice') } : {}),
    redelivered: opts.redelivered,
  })
  if (!n.alert) {
    // Held at the last moment: this copy stays out of the way (the question itself still waits).
    app.db.run('UPDATE notifications SET read = 1, replaced_by = ? WHERE id = ?', r.notification_id ?? r.id, n.id)
    bus.publish({ type: 'notification.read', ids: [n.id] })
    return null
  }
  if (r.notification_id) app.notifications.replace([r.notification_id], n.id)
  app.db.run("UPDATE asks SET notification_id = ?, nivel = 'ahora', reason = NULL, updated_at = ? WHERE id = ?", n.id, now(), r.id)
  publish(app.db, r.id, 'ask.updated')
  return n
}

/** The ask's routine data, when it proposes one. */
function routineOf(r: AskRow): RoutineSpec | null {
  return parseJson<RoutineSpec | null>(r.routine, null)
}

function close(app: AttentionApp, r: AskRow, status: AskStatus, answer: Ask['answer'] = null) {
  app.db.run('UPDATE asks SET status = ?, answer = ?, updated_at = ? WHERE id = ?', status, answer ? JSON.stringify(answer) : null, now(), r.id)
  if (r.notification_id) app.notifications.markRead([r.notification_id])
}

/** A question nobody needs any more (a newer one on its subject, or the agent resolved it). */
export function withdrawAsk(app: AttentionApp, askId: string, _why = 'superseded'): Ask | undefined {
  const r = askRow(app.db, askId)
  if (!r || r.status !== 'open') return undefined
  close(app, r, 'withdrawn')
  const routine = routineOf(r)
  if (routine) closeProposal(app.db, routine.proposalId, 'withdrawn')
  suggestionAskClosed(app.db, r, 'withdrawn')
  return publish(app.db, askId, 'ask.updated')
}

/**
 * When the next digest at her waking up goes out: today's, if she has not woken up yet (inside her quiet hours, its
 * end; past them, any moment now — the net or her first heartbeat); else tomorrow's.
 */
function nextWakeDigest(db: Db, at: Date): Date {
  const { quiet } = rhythm(db, at)
  if (wakeDay(quiet, at) !== lastWakeDay(db)) return isQuiet(quiet, at) ? nextAt(quiet.end, at) : at
  return nextAt(quiet.end, at)
}

/** Two hours after that digest: until then an unseen (or money/security) question stays open. */
function afterNextWake(db: Db, at: Date): Date {
  return new Date(nextWakeDigest(db, at).getTime() + AFTER_WAKE_MS)
}

/**
 * Questions whose time passed. One she never saw, or an unanswered one about money or security, is not dropped
 * before the digest of her next waking up carried it (it lives until two hours after); the rest expire, leave every
 * device, and count as ignored only if she saw them (createAsk). The caller does not call this while Faro is paused.
 */
export function expireAsks(app: AttentionApp, at = new Date()): number {
  const rows = app.db.all<AskRow>("SELECT * FROM asks WHERE status = 'open' AND expires_at < ?", at.toISOString())
  const lastDigest = Date.parse(app.db.setting<string>('digest.lastAt', ''))
  let expired = 0
  for (const r of rows) {
    // A digest at her waking up went out after it (and, open, it was in it): it was carried.
    const carried = Number.isFinite(lastDigest) && lastDigest > Date.parse(r.created_at)
    const unseen = !r.seen_at && !r.replied_at
    // Money or security by its reason or by its own words (the model may have left por_que_ahora out).
    const weighty = !!askWeight(r)
    if (!hasVaultEditProposal(app.db, r.id) && !carried && (unseen || weighty)) {
      app.db.run('UPDATE asks SET expires_at = ?, updated_at = ? WHERE id = ?', afterNextWake(app.db, at).toISOString(), now(), r.id)
      publish(app.db, r.id, 'ask.updated')
      continue
    }
    close(app, r, 'expired')
    const routine = routineOf(r)
    if (routine) closeProposal(app.db, routine.proposalId, 'expired')
    suggestionAskClosed(app.db, r, 'expired')
    publish(app.db, r.id, 'ask.updated')
    expired++
  }
  return expired
}

/** «Más tarde»: the notice leaves her devices and the question waits, open, for the next digest. */
export function laterAsk(app: AttentionApp, askId: string, at = new Date()): Ask {
  // Old clients and queued notifications can still call /later; they cannot extend a sealed review's TTL.
  if (hasVaultEditProposal(app.db, askId)) throw new UserError(say('vault.proposalReview'), 422)
  const r = askRow(app.db, askId)
  if (!r) throw new UserError('Pregunta no encontrada', 404)
  if (r.status !== 'open') throw new UserError('Esa pregunta ya no está abierta', 409)
  // It must live until after the next waking up.
  const nextWake = nextAt(rhythm(app.db, at).quiet.end, at)
  const until = new Date(Math.max(Date.parse(r.expires_at), nextWake.getTime() + 12 * HOUR_MS)).toISOString()
  app.db.run("UPDATE asks SET later_at = ?, nivel = 'resumen', seen_at = COALESCE(seen_at, ?), expires_at = ?, updated_at = ? WHERE id = ?", at.toISOString(), at.toISOString(), until, now(), askId)
  if (r.notification_id) app.notifications.markRead([r.notification_id])
  return publish(app.db, askId, 'ask.updated')
}

/**
 * Her answer: a button ({ option }) or her own words ({ text }); { option: 'later' } is «Más tarde». The agent hears it
 * once, in a hidden turn of the chat where the card is, and acts (through the gate, as always). What came of it is
 * kept on the card (watchOutcome).
 */
export function answerAsk(app: AttentionApp & Pick<App, 'runtime' | 'tasks' | 'conversations' | 'agents' | 'policy' | 'introduce'>, askId: string, body: any, at = new Date(), who?: Principal): Ask {
  // Validate the original input before clipping, closing the card, logging or queueing a continuation. `plain: true`:
  // she sends her words as she wrote them (a boolean from her own app; any other value is no choice of hers).
  const asWritten = body?.plain === true
  if (typeof body?.text === 'string' && secretAnswer(body.text, asWritten)) throw new UserError(say('attention.privateAnswer'), 422)
  if (hasVaultEditProposal(app.db, askId)) return answerVaultEdit(app as App, askId, body, who, at)
  const r = askRow(app.db, askId)
  if (!r) throw new UserError(say('attention.questionNotFound'), 404)
  assertSafeAnswer(app.db, r, body?.text, asWritten)
  if (body?.option === LATER.id) return laterAsk(app, askId, at)
  // A repaired card has a server-owned choice contract. Its translated explanation is not a new
  // model request: reclassifying it rejected the English unlock buttons. Text is rejected above;
  // the selected ID is still checked against the current stored options below.
  // Legacy, unrepaired cards remain protected, with a message for the person (not model instructions).
  if (!replyPolicy(app.db, r.id)) {
    const kind = credentialSolicitation(privacyContext(r))
    if (kind) throw new UserError(say(kind === 'manual_unlock' ? 'attention.unlockAnswer' : 'attention.privateAnswer'), 422)
  }
  if (r.status === 'open' && r.expires_at < at.toISOString()) expireAsks(app, at)
  const fresh = askRow(app.db, askId)!
  if (fresh.status !== 'open') throw new UserError(say('attention.questionClosed'), 409)
  const options = parseJson<AskOption[]>(fresh.options, [])
  const chosen = typeof body?.option === 'string' ? options.find((o) => o.id === body.option) : undefined
  const text = clip(body?.text, 1000)
  if (!chosen && !text) throw new UserError(say(typeof body?.option === 'string' ? 'attention.optionUnavailable' : 'attention.chooseAnswer'))
  const answer = { option: chosen?.id ?? null, label: chosen?.label ?? text.slice(0, 80), text: chosen ? null : text, at: at.toISOString() }
  // A proposed agent (services/agent-suggestions.ts): «Crear» is her yes for exactly the card she saw, checked before
  // anything is written; a theme some agent of hers takes by now is closed (and its card withdrawn) instead.
  const suggestion = fresh.agent_suggestion ? suggestionRow(app.db, fresh.agent_suggestion) : undefined
  const accepting = suggestion && chosen?.id === 'agent-create' ? acceptGuard(app, suggestion, body?.suggestionToken, () => withdrawAsk(app, askId)) : undefined
  let conversationId: string
  app.db.tx(() => {
    // Legacy ordinary cards may have no surviving chat. Bind their existing fallback before sealing the
    // human receipt, atomically with the answer. Finance decisions keep their original review scope.
    const conversation = fresh.conversation_id ? app.db.get<{ id: string; agent_id: string }>('SELECT id, agent_id FROM conversations WHERE id = ?', fresh.conversation_id) : undefined
    if (conversation && conversation.agent_id !== fresh.agent_id) throw new UserError(say('attention.humanDecisionRequired'), 409)
    if (!conversation && app.db.get('SELECT id FROM banking_reviews WHERE ask_id = ?', askId)) throw new UserError(say('attention.humanDecisionRequired'), 409)
    conversationId = conversation?.id ?? app.conversations.current(fresh.agent_id).id
    if (conversationId !== fresh.conversation_id) {
      app.db.run('UPDATE asks SET conversation_id = ? WHERE id = ?', conversationId, askId)
      fresh.conversation_id = conversationId
    }
    // The agent, its chat and her answer are one write: never an agent made behind a card still open.
    if (suggestion && accepting) acceptNow(app, suggestion, accepting.main, accepting.spec)
    else if (suggestion) closeSuggestion(app.db, suggestion.id, chosen ? 'declined' : 'answered')
    close(app, fresh, 'answered', answer)
    if (who) recordAuthenticatedAskDecision(app.db, askId, who)
  })
  app.db.run('UPDATE asks SET seen_at = COALESCE(seen_at, ?) WHERE id = ?', at.toISOString(), askId)
  const ask = publish(app.db, askId, 'ask.updated')
  app.activity.add(fresh.agent_id, 'ask', say('attention.respondisteLabelAQuestion', { label: answer.label, question: fresh.question }), { askId, conversationId: fresh.conversation_id })

  // The repaired buttons confirm access only; they cannot accept a former routine proposal.
  // «Crear» made the agent and opened its chat, and «No, gracias» is final: nothing is left for Faro to do (no turn, no cost).
  if (suggestion && chosen) return ask
  const routine = replyPolicy(app.db, fresh.id) ? null : routineOf(fresh)
  const spec = suggestion ? specOf(suggestion) : null
  const then = routine
    ? answerRoutine(app, { agentId: fresh.agent_id, routine, optionId: chosen?.id, label: chosen?.label ?? null, then: chosen?.then, legacy: !options.some((o) => o.id.startsWith('routine-')) })
    : chosen
      ? chosen.then
      : spec
        ? `${proposalLine(spec)}. Haz lo que pide; si lo quiere, créalo con agent_create con esos datos o con los cambios que diga.`
        : 'Haz lo que pide; si algo no está claro, pregúntale en una frase.'
  const said = chosen ? `[Tu persona eligió: «${chosen.label}»] ${then}` : `[Tu persona respondió con sus palabras: «${text}»] ${then}`
  const marker = `[Respuesta a tu pregunta «${fresh.question}»]`
  const startSeq = Number(app.db.get('SELECT MAX(seq) AS s FROM messages WHERE conversation_id = ?', conversationId!)?.s ?? 0)
  // A routine accepted or declined needs nothing more from the agent than a word: nothing to watch.
  if (!routine) watchOutcome(app, { askId, conversationId: conversationId!, marker, startSeq, question: fresh.question, label: answer.label })
  app.runtime.resume(conversationId!, `${marker}\n${said}`, 'ask', !!fresh.tainted)
  return ask
}

/**
 * She answered in the chat with her own words while the card was open (the agent saw the question in its context):
 * the question is answered with them, without another turn (the agent is already acting on them). Or it withdraws a
 * question that no longer makes sense.
 */
export function resolveAsk(app: AttentionApp, askId: string, input: { text?: unknown; withdraw?: boolean; agentId?: string }, at = new Date()): Ask {
  const r = askRow(app.db, askId)
  if (!r) throw new UserError('No encontré esa pregunta')
  if (input.agentId && r.agent_id !== input.agentId) throw new UserError('Esa pregunta no es tuya')
  if (hasVaultEditProposal(app.db, askId) && !input.withdraw) throw new UserError(say('vault.proposalReview'), 422)
  assertSafeAnswer(app.db, r, input.text)
  if (r.status !== 'open') throw new UserError('Esa pregunta ya no está abierta')
  if (input.withdraw) {
    const done = withdrawAsk(app, askId, 'resolved')!
    // Taking back a question she may have seen is something done: the Bitácora says so (and a pass is not erased).
    app.activity.add(r.agent_id, 'ask', say('attention.retiroLaPreguntaQuestionYaNo', { question: r.question }), { askId, conversationId: r.conversation_id, withdrawn: true })
    return done
  }
  const text = clip(input.text, 1000)
  if (!text) throw new UserError('Di con qué palabras te respondió (respuesta), o retírala (retirar: true)')
  const answer = { option: null, label: text.slice(0, 80), text, at: at.toISOString() }
  close(app, r, 'answered', answer)
  app.db.run('UPDATE asks SET seen_at = COALESCE(seen_at, ?), replied_at = COALESCE(replied_at, ?) WHERE id = ?', at.toISOString(), at.toISOString(), askId)
  const routine = routineOf(r)
  if (routine) closeProposal(app.db, routine.proposalId, 'answered')
  suggestionAskClosed(app.db, r, 'answered')
  app.activity.add(r.agent_id, 'ask', say('attention.respondisteLabelAQuestion', { label: answer.label, question: r.question }), { askId, conversationId: r.conversation_id, typed: true })
  return publish(app.db, askId, 'ask.updated')
}

/** She wrote in a chat: the questions open there were in front of her (seen), and she may have answered by typing. */
export function noteReply(app: AttentionApp, conversationId: string, at = new Date()): string[] {
  const ts = at.toISOString()
  const open = app.db.all<{ id: string }>("SELECT id FROM asks WHERE conversation_id = ? AND status = 'open' AND created_at <= ?", conversationId, ts).map((r) => r.id)
  for (const askId of open) {
    app.db.run('UPDATE asks SET replied_at = ?, seen_at = COALESCE(seen_at, ?) WHERE id = ?', ts, ts, askId)
  }
  return open
}

/** Lines for the agent's context in a chat turn: the questions still open there, so a typed answer closes them. */
export function openAsksNote(db: Db, conversationId: string): string[] {
  const open = listAsks(db, 'open', conversationId).filter(a => !hasVaultEditProposal(db, a.id)).slice(0, 3)
  if (!open.length) return []
  return [
    'Preguntas tuyas aún abiertas en este chat (con botones en su pantalla):',
    ...open.map((a) => `- (${a.id}) «${a.question}» · opciones: ${a.options.map((o) => o.label).join(' / ')}`),
    'Si lo que te escribe ahora responde a una, ciérrala con ask_resolve (id y sus palabras) y actúa según eso; si ya no hace falta, retírala (retirar: true).',
  ]
}

// ── What came of her answer ───────────────────────────────────────────────────────────────────────────────

const OUTCOME_WAIT_MS = 30 * 60_000
const FAILED = /^(Error\b|Bloqueado\b|No usé\b|En una pasada de fondo\b|\(prueba\))/

/**
 * Watches the turn her answer started: when it ends, the card says «Hecho: …» or what failed, and a failure becomes
 * a free notice (she may have answered from a lock screen and never see the chat).
 */
function watchOutcome(app: AttentionApp & Pick<App, 'conversations'>, input: { askId: string; conversationId: string; marker: string; startSeq: number; question: string; label: string }) {
  let off: () => void = () => undefined
  const timer = setTimeout(() => off(), OUTCOME_WAIT_MS)
  timer.unref?.()
  off = bus.subscribe((e) => {
    if (e.type !== 'run.finished' || e.conversationId !== input.conversationId) return
    try {
      const after = app.db.all<{ seq: number; role: string; content: string; tool_name: string | null; source: string; meta: string | null }>(
        'SELECT seq, role, content, tool_name, source, meta FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq',
        input.conversationId,
        input.startSeq,
      )
      const start = after.findIndex((m) => m.role === 'user' && m.content.includes(input.marker))
      // An earlier turn of that chat finished first: keep waiting for ours.
      if (start < 0) return
      off()
      clearTimeout(timer)
      const turn = after.slice(start + 1)
      const last = new Map<string, string>()
      for (const m of turn) if (m.role === 'tool' && m.tool_name) last.set(m.tool_name, m.content)
      const failedTool = [...last.entries()].find(([, content]) => FAILED.test(content.trim()))
      // A later optimistic model sentence (or another call of the same tool) cannot verify an uncertain write.
      const unresolved = turn.filter(m => m.role === 'tool').map(m => toolOutcome(parseJson<Record<string, unknown>>(m.meta, {}).outcome)).filter(Boolean)
      const uncertain = unresolved.includes('blocked') ? 'blocked' : unresolved.includes('unverified') ? 'unverified' : undefined
      const errored = !!e.error || turn.some((m) => m.role === 'assistant' && m.source === 'error')
      const status: AskOutcome['status'] = errored || failedTool || uncertain ? 'failed' : 'done'
      // What the agent told her in that turn, from its first words (a failure is usually explained there, and the
      // last line is often only «lo reintento a las 7:56»), without Markdown, as a lock screen may show it.
      const said = turn
        .filter((m) => m.role === 'assistant' && m.source !== 'relief' && m.content.trim())
        .map((m) => m.content.replace(/\*\*|__|`/g, '').replace(/^\s*>\s?/gm, ''))
        .join(' ')
      const text = uncertain ? say(uncertain === 'blocked' ? 'attention.resultBlocked' : 'attention.resultUnverified') : lockScreenText(said || (failedTool ? failedTool[1] : ''), 200) || (status === 'done' ? 'Hecho.' : 'No pude terminarlo.')
      const outcome: AskOutcome = { status, text, at: now() }
      app.db.run('UPDATE asks SET outcome = ? WHERE id = ?', JSON.stringify(outcome), input.askId)
      publish(app.db, input.askId, 'ask.updated')
      if (status === 'failed') {
        const r = askRow(app.db, input.askId)
        app.notifications.send({
          agentId: r?.agent_id ?? null,
          title: say('attention.noSalioDelTodoLockscreentext', { lockScreenText: lockScreenText(input.label, 40) }),
          body: text,
          urgency: 'normal',
          conversationId: input.conversationId,
          kind: 'reply',
          tainted: !!r?.tainted,
        })
      }
    } catch (err: any) {
      log.warn('ask outcome:', err?.message ?? err)
    }
  })
}

// ── Held «ahora»: ring when the reason to hold is gone ────────────────────────────────────────────────────

interface Held {
  kind: 'notice' | 'ask'
  id: string
  createdAt: string
  /** The reason it asked to ring for, in the agent's words ('' for none). */
  why: string
  origin: Origin
  hers: boolean
  /** The turn that wrote it had read content from outside: its limits still hold when it rings later. */
  tainted: boolean
  /**
   * The conversation its run was in (for a question that took its wish to ring from news, the news'): the day's count
   * of her own task is counted there.
   */
  source: string | null
  /** What it is about (its reason, subject or title): only to order what waits. */
  weight: Weight | null
  until: string | null
  held: string | null
  row: any
}

/** Which held one rings first when several wait: about her account, hers, about money, the rest. */
const heldRank = (x: Held) => (x.weight === 'seguridad' ? 0 : x.hers ? 1 : x.weight === 'dinero' ? 2 : 3)

function heldItems(db: Db, at: Date): Held[] {
  const since = new Date(at.getTime() - RETRY_HOURS * HOUR_MS).toISOString()
  const notices = db
    .all<any>(
      "SELECT * FROM notifications WHERE kind = 'notice' AND alert = 0 AND read = 0 AND seen_at IS NULL AND replaced_by IS NULL AND digest_id IS NULL AND created_at >= ? AND json_extract(data, '$.retry.why') IS NOT NULL AND json_extract(data, '$.retry.done') IS NULL ORDER BY created_at",
      since,
    )
    .map((r): Held => {
      const data = parseJson<{ retry: HeldRetry; held?: string; tainted?: boolean }>(r.data, {} as any)
      return { kind: 'notice', id: r.id, createdAt: r.created_at, why: String(data.retry.why ?? ''), origin: data.retry.origin, hers: !!data.retry.hers, tainted: !!data.retry.tainted || !!data.tainted, source: r.conversation_id ?? null, weight: noticeWeight(r), until: data.retry.until ?? null, held: data.held ?? null, row: r }
    })
  const asks = db
    .all<AskRow>(
      "SELECT * FROM asks WHERE status = 'open' AND nivel = 'resumen' AND why_now IS NOT NULL AND later_at IS NULL AND seen_at IS NULL AND replied_at IS NULL AND (reason IS NULL OR reason != ?) AND created_at >= ? ORDER BY created_at",
      IN_DIGEST,
      since,
    )
    .map((r): Held => ({ kind: 'ask', id: r.id, createdAt: r.created_at, why: r.why_now ?? '', origin: (r.origin as Origin) ?? 'background', hers: !!r.hers, tainted: !!r.tainted, source: r.news_by ?? r.origin_conversation_id ?? r.conversation_id, weight: askWeight(r), until: r.expires_at, held: r.reason, row: r }))
  return [...notices, ...asks].sort((a, b) => heldRank(a) - heldRank(b) || (a.createdAt < b.createdAt ? -1 : 1))
}

function stopRetry(db: Db, notificationId: string, done: string) {
  db.run("UPDATE notifications SET data = json_set(data, '$.retry.done', ?) WHERE id = ?", done, notificationId)
}

/**
 * What wanted to ring and was held gets its moment (docs/profundidad A2): out of her quiet hours, a held «ahora» rings
 * (one per beat; one a turn that read outside content wrote, once its hour passed); what the day's count held goes
 * into a free catch-up digest («Lo que te esperaba») at her next presence or, as a net, three hours later. A notice
 * whose deadline passed stops trying (it stays in the inbox for the next digest).
 */
export function redeliverHeld(app: AttentionApp & Pick<App, 'agents'>, at = new Date()): { rang: string[]; digest: Notification | null } {
  const out = { rang: [] as string[], digest: null as Notification | null }
  const { quiet } = rhythm(app.db, at)
  if (isQuiet(quiet, at)) return out
  // Her quiet hours are over but she is not up yet (her waking up, or the net after it, has not come): the digest at
  // her waking up takes what the night held, security and money first.
  if (wakeDay(quiet, at) !== lastWakeDay(app.db)) return out
  const budgetHeld: Held[] = []
  for (const item of heldItems(app.db, at)) {
    if (item.until && Date.parse(item.until) <= at.getTime()) {
      if (item.kind === 'notice') stopRetry(app.db, item.id, 'pasó su momento')
      continue
    }
    // A question whose wish came with news is judged by the day of the conversation that sent it (its source): one held
    // because that task had spent its day rings once the task has room again, and on no other conversation's count.
    const t = triage(app.db, { nivel: 'ahora', porQueAhora: item.why, origin: item.origin, hers: item.hers, tainted: item.tainted, conversationId: item.source, at })
    if (t.nivel !== 'ahora') {
      if (t.held === BUDGET_HELD) budgetHeld.push(item)
      continue
    }
    const free = freeRing(item.hers, item.tainted)
    if (!free && app.notifications.sentToday(at) >= app.notifications.budget()) {
      budgetHeld.push(item)
      continue
    }
    if (out.rang.length) continue
    if (item.kind === 'ask') {
      const n = ringAsk(app, item.row as AskRow, item.why, { redelivered: true, free, hers: item.hers, tainted: item.tainted, by: (item.row as AskRow).news_by })
      if (n) out.rang.push(n.id)
    } else {
      const r = item.row
      // What the held row recorded of its writer: a notice from a run that read outside content keeps that when it
      // rings, or its preview would name the sites and addresses its first copy hid (basics.ts send).
      const kept = parseJson<{ tainted?: boolean; from?: string; standIn?: string }>(r.data, {})
      const n = app.notifications.send({
        agentId: r.agent_id,
        title: r.title,
        body: r.body,
        urgency: urgencyOf(true),
        conversationId: r.conversation_id,
        nivel: 'ahora',
        why: item.why || null,
        thread: r.thread,
        free,
        hers: item.hers,
        redelivered: true,
        ...(kept.tainted ? { tainted: true } : {}),
        ...(kept.from ? { from: kept.from } : {}),
        ...(kept.standIn ? { standIn: kept.standIn } : {}),
      })
      if (n.alert) {
        app.notifications.replace([r.id], n.id)
        stopRetry(app.db, r.id, 'sonó')
        out.rang.push(n.id)
      } else app.notifications.replace([n.id], r.id)
    }
  }
  if (!budgetHeld.length) return out
  const lastCatchUp = Date.parse(app.db.setting<string>('digest.catchupAt', ''))
  if (Number.isFinite(lastCatchUp) && at.getTime() - lastCatchUp < CATCHUP_GAP_MS) return out
  const first = Math.min(...budgetHeld.map((x) => Date.parse(x.createdAt)))
  const back = lastPresence(app.db, new Date(at.getTime() + 1))
  if ((back && back.getTime() >= first + CATCHUP_AFTER_MS) || at.getTime() - first >= CATCHUP_NET_MS) {
    out.digest = sendDigest(app, { at, catchUp: { notices: budgetHeld.filter((x) => x.kind === 'notice').map((x) => x.id), asks: budgetHeld.filter((x) => x.kind === 'ask').map((x) => x.id) } })
  }
  return out
}

// ── The digest («Mientras dormías») ───────────────────────────────────────────────────────────────────────

/**
 * Security, then money, then the rest — by the reason it was asked with or, without one, by its own words
 * (askWeight); among equals, one she has not had on her lock screen yet, then the oldest.
 */
const weightyFirst = (a: Ask, b: Ask, db: Db) => {
  const w = (x: Ask) => {
    const r = askRow(db, x.id)
    return weightRank(r ? askWeight(r) : null)
  }
  const rang = (x: Ask) => (x.nivel === 'ahora' ? 1 : 0)
  // A proposed agent goes after every real question: never the digest's first line, nor its buttons.
  const idea = (x: Ask) => (x.agentSuggestion ? 1 : 0)
  return idea(a) - idea(b) || w(a) - w(b) || rang(a) - rang(b) || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)
}

/** A notice waiting for the digest, with what it weighs (security and money lead). */
export interface PendingNotice extends Notification {
  /** What it is about (its reason, subject or title). */
  weight: Weight | null
}

/** What waits for her: resumen notices not yet bundled and still unread, and the open questions (money and security first, both). */
export function pendingDigest(db: Db, at = new Date()): { notices: PendingNotice[]; asks: Ask[] } {
  const since = new Date(at.getTime() - 72 * HOUR_MS).toISOString()
  const rows = db.all<any>("SELECT * FROM notifications WHERE kind = 'notice' AND nivel = 'resumen' AND digest_id IS NULL AND read = 0 AND replaced_by IS NULL AND created_at >= ? ORDER BY created_at", since)
  const notices = rows
    .map((r) => {
      const weight = noticeWeight(r)
      return { id: r.id, title: r.title, body: r.body, agentId: r.agent_id, conversationId: r.conversation_id, thread: r.thread, createdAt: r.created_at, weight } as PendingNotice
    })
    .sort((a, b) => weightRank(a.weight) - weightRank(b.weight) || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
  return {
    notices,
    asks: listAsks(db, 'open')
      .filter((a) => a.expiresAt >= at.toISOString())
      // A proposed agent is told in one summary only: asked once, not every morning while its card waits.
      .filter((a) => !a.agentSuggestion || askRow(db, a.id)?.reason !== IN_DIGEST)
      .sort((a, b) => weightyFirst(a, b, db)),
  }
}

/** What an open question weighs (for the digest's first line and the brief's check). */
export function weightOfAsk(db: Db, askId: string): Weight | null {
  const r = askRow(db, askId)
  return r ? askWeight(r) : null
}

/**
 * A question's line in the summary, as a lock screen may show it. A proposed agent's says only that Faro has an idea for
 * her team: what it noticed, whatever the theme, is for the card inside the app.
 */
const digestLine = (a: Ask, max = 120) => (a.agentSuggestion ? say('agentSuggest.digest') : lockScreenText(a.question, max))

const count = (n: number, kind: 'question' | 'notice' | 'routine') => say(`attention.${kind}${n === 1 ? 'One' : 'Many'}`, { count: n })
const joinCounts = (parts: string[]) => parts.length > 1 ? say('attention.joinLast', { before: parts.slice(0, -1).join(', '), last: parts.at(-1)! }) : (parts[0] ?? '')
const waiting = (parts: string[], n: number) => say(n === 1 ? 'attention.waitingOne' : 'attention.waitingMany', { items: joinCounts(parts) })

/**
 * One free notice with everything that waited; `brief` is the morning brief's own line when it ran at waking up.
 * It carries the buttons of its first question (money and security first), so the one decision that matters can be
 * taken from the lock screen. `catchUp`: only these (what the budget held today), titled «Lo que te esperaba».
 * Nothing waiting and no brief: nothing is sent («Termina: no es un feed infinito»).
 */
export function sendDigest(
  app: AttentionApp & Pick<App, 'agents'>,
  input: { at?: Date; brief?: { title: string; body: string; tainted?: boolean }; routines?: DigestItem[]; catchUp?: { notices: string[]; asks: string[] }; idempotencyKey?: string } = {},
): Notification | null {
  const at = input.at ?? new Date()
  // Sent already under its key (a restart cut what came after the push): never pushed twice, and what it carries is
  // filed as in it.
  const sent = input.idempotencyKey ? app.notifications.sent(input.idempotencyKey) : undefined
  if (sent) {
    fileDigest(app.db, sent, new Date(sent.createdAt), !!input.catchUp)
    return sent
  }
  let { notices, asks }: { notices: (Notification & { weight?: Weight | null })[]; asks: Ask[] } = pendingDigest(app.db, at)
  if (input.catchUp) {
    const pick = input.catchUp
    notices = pick.notices.map((x) => app.notifications.get(x)).filter((n): n is Notification => !!n)
    asks = asks.filter((a) => pick.asks.includes(a.id))
  }
  const items: DigestItem[] = [
    ...asks.map((a) => ({ kind: 'ask' as const, id: a.id, title: digestLine(a) })),
    ...notices.map((n) => ({ kind: 'notice' as const, id: n.id, title: n.title })),
    ...(input.routines ?? []),
  ]
  if (!items.length && !input.brief) return null
  const parts: string[] = []
  if (asks.length) parts.push(count(asks.length, 'question'))
  if (notices.length) parts.push(count(notices.length, 'notice'))
  if (input.routines?.length) parts.push(count(input.routines.length, 'routine'))
  const summary = parts.length ? waiting(parts, items.length) : ''
  const lines = items.slice(0, 3).map((i) => `· ${i.title}`)
  // What weighs most (security, then money) is the notice's first line, written by Faro, whatever the brief says:
  // the buttons it carries are that question's. Then the brief's own line, then what else waits.
  const leadAsk = asks[0] && weightOfAsk(app.db, asks[0].id) ? asks[0] : undefined
  const leadNotice = !leadAsk ? notices.find((n) => n.weight ?? noticeWeight({ why: n.why, thread: n.thread, title: n.title, body: n.body })) : undefined
  const lead = leadAsk ? lockScreenText(leadAsk.question, 140) : leadNotice ? lockScreenText(leadNotice.title, 140) : ''
  const rest = (() => {
    const restAsks = leadAsk ? asks.length - 1 : asks.length
    const restNotices = leadNotice ? notices.length - 1 : notices.length
    const p: string[] = []
    if (restAsks) p.push(count(restAsks, 'question'))
    if (restNotices) p.push(count(restNotices, 'notice'))
    if (input.routines?.length) p.push(count(input.routines.length, 'routine'))
    if (!p.length) return ''
    const n = restAsks + restNotices + (input.routines?.length ?? 0)
    const next = asks.find((a) => a !== leadAsk)
    return say('attention.also', { text: `${waiting(p, n)}${next ? `: ${digestLine(next)}` : ''}` })
  })()
  const body = input.brief
    ? lead
      ? [lead, input.brief.body, rest].filter(Boolean).join('\n')
      : [input.brief.body, summary ? say('attention.also', { text: `${summary}${asks[0] ? `: ${digestLine(asks[0])}` : ''}` }) : ''].filter(Boolean).join('\n')
    : [`${summary.charAt(0).toUpperCase()}${summary.slice(1)}:`, ...lines, items.length > 3 ? say('attention.moreItems', { count: items.length - 3 }) : ''].filter(Boolean).join('\n')
  const title = input.catchUp ? say('attention.loQueTeEsperaba') : input.brief?.title || (at.getHours() < 12 ? say('attention.mientrasDormias') : say('attention.loQueTeEsperaba'))
  const main = asks[0]
  const n = app.notifications.send({
    agentId: app.agents.main()?.id ?? null,
    title,
    body,
    kind: 'digest',
    ...(!input.catchUp ? { standIn: `summary:${dayOf(at)}` } : {}),
    urgency: 'normal',
    items,
    ...(main && !main.vaultEdit && !main.agentSuggestion ? { ask: noticeButtons(main.id, main.options, main.replyPolicy) } : {}),
    // What the brief line was written from counts too: a brief that read her mail may quote its senders and links.
    tainted: !!input.brief?.tainted || asks.some((a) => !!askRow(app.db, a.id)?.tainted),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  })
  fileDigest(app.db, n, at, !!input.catchUp)
  return n
}

/** What a digest carries is in it: its notices point to it and stop trying to ring, its questions wait there. */
function fileDigest(db: Db, digest: Notification, at: Date, catchUp: boolean) {
  for (const x of digest.items ?? []) {
    if (x.kind === 'notice') {
      db.run('UPDATE notifications SET digest_id = ? WHERE id = ?', digest.id, x.id)
      stopRetry(db, x.id, 'en un resumen')
    }
    // A question the digest carries waits there (with its buttons), not as a held one still trying to ring.
    else if (x.kind === 'ask') db.run("UPDATE asks SET reason = ? WHERE id = ? AND nivel = 'resumen'", IN_DIGEST, x.id)
  }
  db.setSetting(catchUp ? 'digest.catchupAt' : 'digest.lastAt', at.toISOString())
}

// ── The morning brief at waking up: its own notice becomes the digest's ───────────────────────────────────

/** `tainted`: the run that wrote the line had read content from outside (so the digest's preview names no site). */
type CapturedNotice = { title: string; body: string; tainted?: true }
const capturing = new Map<string, { notice: CapturedNotice | null; refused: number }>()

/** While the brief runs at waking up, its notify_user is kept for the single digest notice instead of sent. */
export function startCapture(conversationId: string) {
  capturing.set(conversationId, { notice: null, refused: 0 })
}
export function endCapture(conversationId: string): CapturedNotice | null {
  const v = capturing.get(conversationId)?.notice ?? null
  capturing.delete(conversationId)
  return v
}

/** «Sin correos importantes», «correo limpio», «solo newsletters», «nada urgente»: the brief says nothing weighs. */
const NOTHING_CLAIM =
  /\b(sin (correos?|mensajes?|emails?|nada|avisos?|alertas?|novedades?)( \S+){0,2} (importantes?|urgentes?|relevantes?|de interes)|sin novedades|nada (importante|urgente|relevante|nuevo|que (destacar|contar|decidir))|(correo|bandeja|buzon) (limpi[oa]|tranquil[oa]|en calma|sin novedad\w*)|solo( (trae|hay|llegaron|han llegado|tienes|ha llegado|son|es))?( \S+){0,2} (newsletters?|boletin\w*|publicidad|promociones?|spam|ofertas)|todo (tranquilo|en orden|bien por aqui)|noche tranquila|ninguna (alerta|novedad|urgencia))\b/
/** «El hotel sigue sin confirmar», «aún no ha llegado»: the brief says something is still missing. */
const STILL_MISSING = /\b(sigue sin|siguen sin|no ha (llegado|contestado|respondido|confirmado|escrito)|no han (llegado|contestado|respondido|confirmado|escrito)|no llego|no llegaron|sin confirmar|pendiente de (confirmar|llegar)|no hay (noticias|confirmacion|respuesta) (de|del)|ni rastro de)\b/

const sentencesOf = (text: string) => text.split(/(?<=[.!?…;])\s+|\n+/).map((s) => s.trim()).filter(Boolean)

/**
 * Whether the brief's line (title and body) contradicts what waited all night (docs/profundidad: «Sin correos
 * importantes» above a security alert; «el hotel sigue sin confirmar» after its confirmation arrived and a night
 * check told her). Returns what is wrong, in words the agent can fix, and the sentences to drop; null when it holds.
 */
export function briefConflict(db: Db, title: string, body: string, at = new Date()): { why: string; drop: string[] } | null {
  const { notices, asks } = pendingDigest(db, at)
  const weighty = [...asks.filter((a) => weightOfAsk(db, a.id)).map((a) => a.question), ...notices.filter((n) => n.weight).map((n) => n.title)]
  const said = [title, ...sentencesOf(body)]
  const drop: string[] = []
  const why: string[] = []
  if (weighty.length) {
    const claims = said.filter((s) => NOTHING_CLAIM.test(plainText(s)))
    if (claims.length) {
      drop.push(...claims)
      why.push(`no digas que no hay nada importante: esta noche llegó «${lockScreenText(weighty[0]!, 100)}» y le espera (Faro lo pone primero en el aviso)`)
    }
  }
  const arrived = [...notices.map((n) => ({ title: n.title, text: `${n.title}\n${n.body}` })), ...asks.map((a) => ({ title: a.question, text: `${a.question}\n${a.why}` }))]
  for (const s of said) {
    if (!STILL_MISSING.test(plainText(s))) continue
    const words = terms(s)
    for (const item of arrived) {
      // What waited says it is still missing too: then the brief agrees with it.
      if (STILL_MISSING.test(plainText(item.text))) continue
      const shared = words.filter((w) => terms(item.text).some((t) => t === w || (w.length >= 5 && t.startsWith(w.slice(0, 5)))))
      if (shared.length < 2) continue
      drop.push(s)
      why.push(`«${lockScreenText(s, 80)}» no es así: esta noche llegó «${lockScreenText(item.title, 90)}»; di lo que trae`)
      break
    }
  }
  return why.length ? { why: why.join('; '), drop: [...new Set(drop)] } : null
}

/**
 * The brief's notify_user at waking up: kept for the digest. A line that contradicts what waited is sent back to the
 * agent once with what is wrong (it rewrites it); the second time the contradicting sentences are dropped in code.
 */
export function captureNotice(db: Db, conversationId: string, title: string, body: string, at = new Date(), tainted = false): { captured: boolean; refused?: string } {
  const state = capturing.get(conversationId)
  if (!state) return { captured: false }
  const conflict = briefConflict(db, title, body, at)
  if (conflict && state.refused < 1) {
    state.refused++
    return { captured: false, refused: `Corrige tu línea: ${conflict.why}. Vuelve a llamar a notify_user con el texto corregido.` }
  }
  let t = clip(title, 120)
  let b = body
  if (conflict) {
    if (conflict.drop.includes(title)) t = 'Tu día'
    b = sentencesOf(body).filter((s) => !conflict.drop.includes(s)).join(' ')
  }
  state.notice = { title: t, body: b.slice(0, 600), ...(tainted ? { tainted: true as const } : {}) }
  return { captured: true }
}

/** What today's digest said, for Hoy. */
export function todayDigest(db: Db, at = new Date()) {
  const start = new Date(at)
  start.setHours(0, 0, 0, 0)
  const r = db.get("SELECT id FROM notifications WHERE kind = 'digest' AND created_at >= ? ORDER BY created_at DESC LIMIT 1", start.toISOString())
  if (!r) return null
  const n = db.get('SELECT * FROM notifications WHERE id = ?', r.id)!
  const data = parseJson<{ items?: DigestItem[] }>(n.data, {})
  return { id: n.id as string, title: n.title as string, body: n.body as string, items: data.items ?? [], createdAt: n.created_at as string, read: !!n.read }
}

/** What today's digests carried: questions, notices and paused routines, each with its title as she read it. */
export function digestedToday(db: Db, at = new Date()): DigestItem[] {
  const start = new Date(at)
  start.setHours(0, 0, 0, 0)
  return db
    .all<{ data: string | null }>("SELECT data FROM notifications WHERE kind = 'digest' AND created_at >= ? ORDER BY created_at", start.toISOString())
    .flatMap((n) => parseJson<{ items?: DigestItem[] }>(n.data, {}).items ?? [])
}

/** What today's digests and brief already told her (for the vigía: «no lo repitas»). */
export function toldToday(db: Db, at = new Date()): string[] {
  const start = new Date(at)
  start.setHours(0, 0, 0, 0)
  const out: string[] = digestedToday(db, at).map((item) => item.title)
  const brief = db.get<{ data: string }>('SELECT data FROM briefs WHERE created_at >= ? ORDER BY created_at DESC LIMIT 1', start.toISOString())
  if (brief) for (const x of parseJson<{ needsYou?: { text: string }[] }>(brief.data, {}).needsYou ?? []) out.push(x.text)
  return [...new Set(out)].slice(0, 10)
}
