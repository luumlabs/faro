import { existsSync } from 'node:fs'
import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import { language, sayIn, type Key, type Lang, type Params } from '../i18n/index.ts'
import { outOfQuota } from '../providers/types.ts'
import { log, now } from '../util.ts'

/*
 * The health board (docs/roadmap.md, Fase 4 «Autodiagnóstico» and «Tablero de salud»): one place where each part of
 * Faro says how it is — `ok`, `degraded` or `error` — with a short detail and a proposed fix, so Faro can say what
 * is wrong and how to fix it instead of sending her to look through Ajustes.
 *
 * The rules:
 *   - A failed attempt counts (fail): the part is `degraded` at once and `error` only after three in a row, so a
 *     blip is not an alarm. Its next success clears it (ok).
 *   - A standing condition that is known for a fact — a sign-in that is missing, a permission that is off — is
 *     `degraded` with its fix (degraded): it is not an attempt, so it never adds up to `error`.
 *   - Healthy parts take no room: summaries list only what is not ok, and only that is kept on disk (the last
 *     known state survives a restart until the part reports again).
 *   - She can put a trouble aside (putAside): it leaves her Bitácora while it is that same trouble (a provider she
 *     does not mean to pay for now), and stays in Ajustes and in what Faro knows of itself. Once the part works
 *     again that is forgotten: if it breaks another day, it is said again.
 *   - One writer per part. Who writes what:
 *       provider:<id>        every model call                      providers/service.ts (metered)
 *       provider-setup:<id>  an agent's provider is connected      refreshHealth, here
 *       connector:<id>       each MCP connector                    services/mcp.ts
 *       mac                  Accessibility and Screen Recording    refreshHealth, here
 *       mac-protection       the protection for the locked screen  services/protected-access.ts (each step it is asked)
 *       banking              the bank connections' last update     refreshHealth, here
 *       push                 Apple's answer to the last push       refreshHealth, here
 *       tailnet              the private network                   noteTailnet (the Mac app reports it)
 *       background           the vigía and the other passes        services/vigia.ts (backgroundRun)
 *       reflection           memory's reflection                   memory/reflect.ts
 *       embeddings           search by meaning: paused, or none    providers/embed-pause.ts (noteEmbeddings…)
 *
 * Texts are kept as catalog keys and said when read: in her language for the app, in Spanish for the model.
 * This file imports nothing that runs a part of Faro (the Mac helper is loaded when it is first asked), so any
 * service can report here without an import cycle.
 */

export type HealthState = 'ok' | 'degraded' | 'error'

/** A text of the i18n catalog with its values, said when it is read. */
export interface Said {
  key: Key
  params?: Params
}

export interface Trouble {
  label: Said
  detail: Said
  fix: Said
}

interface Rec {
  state: HealthState
  /** Failed attempts in a row. */
  failures: number
  label?: Said
  detail?: Said
  fix?: Said
  /** Since when it is not ok. */
  since?: string
  at: string
}

export interface HealthPart {
  optionalSetup?: boolean
  id: string
  state: HealthState
  label: string
  detail: string
  fix: string
  failures: number
  since: string | null
  at: string
  /** She put this trouble aside: it is not in her Bitácora (it is in Ajustes, and Faro still knows of it). */
  aside: boolean
}

/** A part is an alarm only after this many failed attempts in a row. */
export const FAILURES_TO_ERROR = 3
const STORE = 'health.parts'
/** What she put aside: each part with the moment its trouble began (the one she saw). */
const ASIDE = 'health.aside'

const sameSaid = (a: Said | undefined, b: Said | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

export class HealthBoard {
  private recs = new Map<string, Rec>()
  private asides = new Map<string, string>()
  private db: Db
  /** When the Mac's permissions were last asked (refreshHealth): the helper is not started on every read. */
  macCheckedAt = 0

  constructor(db: Db) {
    this.db = db
    try {
      const kept = db.setting<Record<string, Rec>>(STORE, {})
      for (const [id, r] of Object.entries(kept ?? {})) {
        if ((r?.state === 'degraded' || r?.state === 'error') && r.detail?.key && r.fix?.key) this.recs.set(id, { ...r, failures: Number(r.failures) || 0 })
      }
      for (const [id, since] of Object.entries(db.setting<Record<string, string>>(ASIDE, {}) ?? {})) if (typeof since === 'string') this.asides.set(id, since)
    } catch {
      // Unreadable: the board starts empty and each part reports again.
    }
  }

  private keepAsides() {
    try {
      if (!this.db.raw.isOpen) return
      if (this.asides.size) this.db.setSetting(ASIDE, Object.fromEntries(this.asides))
      else this.db.run('DELETE FROM settings WHERE key = ?', ASIDE)
    } catch (e: any) {
      log.warn('health board not saved:', e?.message ?? e)
    }
  }

  /** The trouble is over (or the part is gone): what she had put aside of it is forgotten. */
  private noLongerAside(id: string) {
    if (this.asides.delete(id)) this.keepAsides()
  }

  /**
   * She does not want this trouble in her Bitácora (she saw it and it can wait): it stays out while it is that same
   * trouble (the part has not worked since). False when the part is not failing.
   */
  putAside(id: string): boolean {
    const r = this.recs.get(id)
    if (!r || r.state === 'ok' || !r.since) return false
    this.asides.set(id, r.since)
    this.keepAsides()
    return true
  }

  /** Brings back a trouble she had put aside so it shows again in her Bitácora and at the top of Ajustes. */
  restoreAside(id: string): boolean {
    const r = this.recs.get(id)
    if (!r || r.state === 'ok' || !this.asides.has(id)) return false
    this.asides.delete(id)
    this.keepAsides()
    return true
  }

  /** Only what is not ok is kept, and only when it changed: a healthy Faro writes nothing. */
  private keep() {
    try {
      if (!this.db.raw.isOpen) return
      const failing = Object.fromEntries([...this.recs].filter(([, r]) => r.state !== 'ok'))
      if (Object.keys(failing).length) this.db.setSetting(STORE, failing)
      else this.db.run('DELETE FROM settings WHERE key = ?', STORE)
    } catch (e: any) {
      // A part that reports while the disk is failing must not fail for it.
      log.warn('health board not saved:', e?.message ?? e)
    }
  }

  /** The part worked: whatever it had is cleared. */
  ok(id: string, label?: Said) {
    const r = this.recs.get(id)
    if (r?.state === 'ok') return
    this.recs.set(id, { state: 'ok', failures: 0, label: label ?? r?.label, at: now() })
    if (r) this.keep()
    this.noLongerAside(id)
  }

  /** One failed attempt: `degraded`, and `error` from the third in a row. A different trouble clears a prior aside and starts its own streak. */
  fail(id: string, t: Trouble) {
    const r = this.recs.get(id)
    const sameTrouble = !!r && r.state !== 'ok' && sameSaid(r.detail, t.detail)
    const wasAside = !!r && r.state !== 'ok' && !!r.since && this.asides.get(id) === r.since
    if (r && r.state !== 'ok' && !sameTrouble) this.noLongerAside(id)
    const failures = (r && r.state !== 'ok' && (sameTrouble || !wasAside) ? r.failures : 0) + 1
    this.recs.set(id, { state: failures >= FAILURES_TO_ERROR ? 'error' : 'degraded', failures, ...t, since: sameTrouble && r.since ? r.since : now(), at: now() })
    this.keep()
  }

  /** A standing condition known for a fact (a missing sign-in, a permission that is off): not an attempt, never `error`. */
  degraded(id: string, t: Trouble) {
    const r = this.recs.get(id)
    if (r?.state === 'degraded' && r.failures === 0 && sameSaid(r.detail, t.detail) && sameSaid(r.fix, t.fix)) return
    const sameTrouble = !!r && r.state !== 'ok' && sameSaid(r.detail, t.detail)
    if (r && r.state !== 'ok' && !sameTrouble) this.noLongerAside(id)
    this.recs.set(id, { state: 'degraded', failures: 0, ...t, since: sameTrouble && r.since ? r.since : now(), at: now() })
    this.keep()
  }

  /** The part is gone (a connector removed, a feature switched off): it has no state at all. */
  forget(id: string) {
    this.noLongerAside(id)
    const r = this.recs.get(id)
    if (!r) return
    this.recs.delete(id)
    if (r.state !== 'ok') this.keep()
  }

  state(id: string): HealthState | undefined {
    return this.recs.get(id)?.state
  }

  /** What a failing part's trouble is (its key) and when it last failed; undefined when it is fine or unheard of. */
  trouble(id: string): { key: string; at: string } | undefined {
    const r = this.recs.get(id)
    return r && r.state !== 'ok' && r.detail ? { key: r.detail.key, at: r.at } : undefined
  }

  ids(): string[] {
    return [...this.recs.keys()]
  }

  /** Every part that has reported, what fails first. */
  parts(lang: Lang = language().lang): HealthPart[] {
    const said = (s: Said | undefined) => (s ? sayIn(lang, s.key, s.params) : '')
    const order: Record<HealthState, number> = { error: 0, degraded: 1, ok: 2 }
    return [...this.recs]
      .map(([id, r]) => ({
        id,
        state: r.state,
        label: said(r.label) || id,
        ...(id === 'embeddings' && r.detail?.key === 'health.embeddingsNone' ? { optionalSetup: true } : {}),
        detail: r.state === 'ok' ? '' : said(r.detail),
        fix: r.state === 'ok' ? '' : said(r.fix),
        failures: r.failures,
        since: r.since ?? null,
        at: r.at,
        aside: r.state !== 'ok' && !!r.since && this.asides.get(id) === r.since,
      }))
      .sort((a, b) => order[a.state] - order[b.state] || a.id.localeCompare(b.id))
  }

  /** The summary: only what is not ok. */
  failing(lang?: Lang): HealthPart[] {
    return this.parts(lang).filter((p) => p.state !== 'ok')
  }
}

const boards = new WeakMap<Db, HealthBoard>()

/** The one board of a Faro (of its database: services that have no App report with their Db). */
export function health(db: Db): HealthBoard {
  let b = boards.get(db)
  if (!b) {
    b = new HealthBoard(db)
    boards.set(db, b)
  }
  return b
}

/** A part reports from inside its own work: whatever goes wrong here must never reach it. */
function quietly(work: () => void) {
  try {
    work()
  } catch (e: any) {
    log.warn('health board:', e?.message ?? e)
  }
}

// ── Model providers ──

const providerLabel = (label: string): Said => ({ key: 'health.partProvider', params: { label } })

/** A model call ended: with an answer, or with `error` (never a call she stopped: that says nothing of the provider). */
export function noteProviderCall(db: Db, p: { id: string; label: string }, error?: unknown) {
  quietly(() => {
    const board = health(db)
    const part = `provider:${p.id}`
    if (error === undefined) return board.ok(part, providerLabel(p.label))
    const status = Number((error as { status?: unknown } | null)?.status)
    const http = Number.isInteger(status) && status >= 400 ? status : undefined
    const params = { label: p.label, status: http }
    // Only the status is kept: a provider's own error text can quote the request.
    const [detail, fix]: [Key, Key] =
      http === 401 || http === 403
        ? ['health.providerAuth', 'health.providerAuthFix']
        : http === 402 || http === 429
          ? ['health.providerQuota', 'health.providerQuotaFix']
          : // A plan's limit said in the stream, with no HTTP status of its own (ChatGPT): reached, not unreachable.
            outOfQuota(error)
            ? ['health.providerLimit', 'health.providerQuotaFix']
            : http
            ? ['health.providerDown', 'health.providerDownFix']
            : ['health.providerUnreachable', 'health.providerDownFix']
    board.fail(part, { label: providerLabel(p.label), detail: { key: detail, params }, fix: { key: fix, params } })
  })
}

// ── Connectors (MCP) ──

/**
 * `ready`: connected with its tools; `sign_in`: waiting for her; `failed`: an attempt or the connection failed;
 * `gone`: removed or switched off. `occasion` is the attempt that failed (its client): a connection that drops while
 * its attempt is ending reports the same failure twice, and it is one.
 */
export function noteConnector(db: Db, server: { id: string; name: string }, state: 'ready' | 'sign_in' | 'failed' | 'gone', occasion?: object) {
  quietly(() => {
    const board = health(db)
    const part = `connector:${server.id}`
    const params = { name: server.name }
    const label: Said = { key: 'health.partConnector', params }
    if (state === 'ready') board.ok(part, label)
    else if (state === 'gone') board.forget(part)
    else if (state === 'sign_in') board.degraded(part, { label, detail: { key: 'health.connectorSignIn', params }, fix: { key: 'health.connectorSignInFix', params } })
    else {
      const counted = connectorFailures.get(db) ?? new Map<string, WeakRef<object>>()
      connectorFailures.set(db, counted)
      if (occasion && counted.get(part)?.deref() === occasion) return
      if (occasion) counted.set(part, new WeakRef(occasion))
      board.fail(part, { label, detail: { key: 'health.connectorFailed', params }, fix: { key: 'health.connectorFailedFix', params } })
    }
  })
}
const connectorFailures = new WeakMap<Db, Map<string, WeakRef<object>>>()

// ── Background passes and reflection ──

/**
 * How a background pass ended (services/vigia.ts backgroundRun). A skipped pass, or one cut by her pause, says nothing;
 * one its step ceiling cut (incomplete) ran as it should.
 */
export function noteBackgroundPass(db: Db, status: 'quiet' | 'acted' | 'failed' | 'skipped' | 'incomplete') {
  quietly(() => {
    const label: Said = { key: 'health.partBackground' }
    if (status === 'quiet' || status === 'acted' || status === 'incomplete') health(db).ok('background', label)
    else if (status === 'failed' && db.setting<boolean>('paused', false) !== true)
      health(db).fail('background', { label, detail: { key: 'health.backgroundFailed' }, fix: { key: 'health.backgroundFailedFix' } })
  })
}

/** A reflection on a conversation was kept, or failed (memory/reflect.ts). */
export function noteReflection(db: Db, ok: boolean) {
  quietly(() => {
    const label: Said = { key: 'health.partReflection' }
    if (ok) health(db).ok('reflection', label)
    else health(db).fail('reflection', { label, detail: { key: 'health.reflectionFailed' }, fix: { key: 'health.reflectionFailedFix' } })
  })
}

// ── Search by meaning ──

/**
 * Nothing can embed her memories now (memory/embeddings.ts resolveEmbedder, through providers/embed-pause.ts), so Faro
 * searches them by words. What she is told, one notice at a time:
 *   - `failed`: the Mac's model she turned on could not be made ready, and why;
 *   - `paused`: her main agent's provider refused (no credit, or it will not take the key) and is paused; with `offer`
 *     its fix also says that her Mac can do it;
 *   - `offer` alone: none of her models can, and her Mac can with a free local model of that `size`, which keeps
 *     everything on the Mac: said once, calmly (she can put it aside), with where to turn it on.
 * With none of these (no model of hers works yet, a Mac that cannot run it, the model coming down) there is nothing to
 * say. It is a standing condition, not an attempt: it never adds up to an alarm, and saying it again is the same notice.
 */
export function noteEmbeddingsPaused(db: Db, paused: string[], mac: { offer?: boolean; size?: string; failed?: string } = {}) {
  quietly(() => {
    const board = health(db)
    const label: Said = { key: 'health.partEmbeddings' }
    const size = mac.size ?? ''
    if (mac.failed) return board.degraded('embeddings', { label, detail: { key: 'health.embeddingsMacFailed', params: { reason: mac.failed } }, fix: { key: 'health.embeddingsMacFailedFix' } })
    if (paused.length) {
      const params = { label: paused.join(', '), size }
      return board.degraded('embeddings', { label, detail: { key: 'health.embeddingsPaused', params }, fix: { key: mac.offer ? 'health.embeddingsPausedFixMac' : 'health.embeddingsPausedFix', params } })
    }
    if (mac.offer) return board.degraded('embeddings', { label, detail: { key: 'health.embeddingsNone' }, fix: { key: 'health.embeddingsNoneFix', params: { size } } })
    board.forget('embeddings')
  })
}

/** Her key or settings for a provider changed: a pause said of it goes (resolveEmbedder says it again if it still holds). */
export function notePauseOver(db: Db) {
  quietly(() => {
    const board = health(db)
    if (board.trouble('embeddings')?.key === 'health.embeddingsPaused') board.forget('embeddings')
  })
}

/**
 * Something embeds her memories again (resolveEmbedder chose it): that nothing could, or why the Mac's model failed, is
 * no longer so. A pause of her provider is over only once it answers (noteEmbeddingsAnswered), unless the Mac's model
 * searches in its place (`onMac`).
 */
export function noteEmbeddingsFound(db: Db, onMac: boolean) {
  quietly(() => {
    const board = health(db)
    const now = board.trouble('embeddings')?.key
    if (now && (onMac || now !== 'health.embeddingsPaused')) board.forget('embeddings')
  })
}

/** A provider answered an embedding request: if search by meaning was said to be paused, it is not any more. */
export function noteEmbeddingsAnswered(db: Db) {
  quietly(() => {
    const board = health(db)
    const state = board.state('embeddings')
    if (state && state !== 'ok') board.ok('embeddings', { key: 'health.partEmbeddings' })
  })
}

// ── The protection for the locked screen ──

/**
 * What a step on the Mac said of the protection she installed (services/protected-access.ts): `through` when it let
 * a step through, `refused` when its own service could not be reached or verified (not a grant, nor the Mac still
 * being released by a task), `gone` when it is not installed. While it is installed and refusing, Faro cannot use her
 * apps even with the Mac unlocked.
 */
export function noteProtectedAccess(db: Db, outcome: 'through' | 'refused' | 'gone') {
  quietly(() => {
    const board = health(db)
    const label: Said = { key: 'health.partMacProtection' }
    if (outcome === 'through') board.ok('mac-protection', label)
    else if (outcome === 'gone') board.forget('mac-protection')
    else board.fail('mac-protection', { label, detail: { key: 'health.macProtectionRefused' }, fix: { key: 'health.macProtectionRefusedFix' } })
  })
}

// ── The private network ──

/**
 * What the Mac app says of its Tailscale node (desktop/src/tailnet.ts, PUT /api/system/network). Each report is the
 * node's state after an attempt, so `error` counts as one; a network she never turned on is not a part at all.
 */
export function noteTailnet(db: Db, status: unknown) {
  quietly(() => {
    const state = (status as { state?: unknown } | null)?.state
    const board = health(db)
    const label: Said = { key: 'health.partTailnet' }
    if (state === 'running') board.ok('tailnet', label)
    else if (state === 'needs_login' || state === 'logged_out') board.degraded('tailnet', { label, detail: { key: 'health.tailnetSignIn' }, fix: { key: 'health.tailnetSignInFix' } })
    else if (state === 'needs_machine_auth') board.degraded('tailnet', { label, detail: { key: 'health.tailnetApproval' }, fix: { key: 'health.tailnetApprovalFix' } })
    else if (state === 'error') {
      // The app repeats its status (a reload, a restart of the server): the same failure is not counted twice.
      if (lastTailnet.get(db) !== 'error') board.fail('tailnet', { label, detail: { key: 'health.tailnetError' }, fix: { key: 'health.tailnetErrorFix' } })
    } else if (state === 'stopped' || state === 'unavailable') board.forget('tailnet')
    if (typeof state === 'string') lastTailnet.set(db, state)
  })
}
const lastTailnet = new WeakMap<Db, string>()

// ── What is read when someone looks ──

export interface MacAccess {
  available: boolean
  accessibility: boolean
  screenRecording: boolean
  responsible?: { name?: string | null } | null
}

/** Replaceable by tests: how the Mac's permissions are asked (the real one starts the helper, which never prompts). */
export const healthProbes: { macAccess: () => Promise<MacAccess>; protectedInstalled: () => boolean } = {
  macAccess: async () => (await import('../tools/computer.ts')).macAccessStatus(),
  // Where the installer puts the protection's service (native/locked-use); removing it takes that file away.
  protectedInstalled: () => existsSync('/Library/Application Support/Faro/LockedUse/FaroLockService'),
}

const MAC_RECHECK_MS = 60_000

function probeProviders(app: App, board: HealthBoard) {
  const known = new Map(app.providers.list().map((p) => [p.id, p]))
  const users = new Map<string, string[]>()
  for (const a of app.agents.list()) users.set(a.provider, [...(users.get(a.provider) ?? []), a.name])
  for (const [id, names] of users) {
    const p = known.get(id)
    // A provider that needs no key has nothing to connect; one this Faro does not know is not ours to judge.
    if (!p || p.auth === 'none') continue
    const part = `provider-setup:${id}`
    const params = { label: p.label, agents: names.join(', ') }
    if (p.configured) board.ok(part, providerLabel(p.label))
    else board.degraded(part, { label: providerLabel(p.label), detail: { key: 'health.providerNotConnected', params }, fix: { key: 'health.providerNotConnectedFix', params } })
  }
  for (const id of board.ids()) if (id.startsWith('provider-setup:') && !users.has(id.slice('provider-setup:'.length))) board.forget(id)
}

function probeConnectors(app: App, board: HealthBoard) {
  // The hub writes each connector's state; here only what no longer exists (or she switched off) leaves the board.
  const live = new Set(app.mcp.servers().filter((s) => s.enabled).map((s) => `connector:${s.id}`))
  for (const id of board.ids()) if (id.startsWith('connector:') && !live.has(id)) board.forget(id)
}

function probeBanking(app: App, board: HealthBoard) {
  const label: Said = { key: 'health.partBanking' }
  if (!app.banking.configured()) return board.forget('banking')
  if (app.banking.status().needsAttention) board.degraded('banking', { label, detail: { key: 'health.bankingAttention' }, fix: { key: 'health.bankingAttentionFix' } })
  else board.ok('banking', label)
}

function probePush(app: App, board: HealthBoard) {
  // Read where services/push.ts keeps it, without starting the push service from a status read. Push that was never
  // set up, or that she switched off, is her choice and not a failure.
  const s = app.db.setting<{ enabled?: boolean; lastError?: string | null } | null>('push.apns', null)
  const label: Said = { key: 'health.partPush' }
  if (!s?.enabled) return board.forget('push')
  if (typeof s.lastError === 'string' && s.lastError) {
    board.degraded('push', { label, detail: { key: 'health.pushFailing', params: { reason: s.lastError.replace(/\s+/g, ' ').slice(0, 80) } }, fix: { key: 'health.pushFailingFix' } })
  } else board.ok('push', label)
}

async function probeMac(app: App, board: HealthBoard) {
  // Only where Faro is meant to use this Mac: an agent with the Mac's tools, on a server that may drive it.
  const disabled = app.db.setting<string[]>('capabilities.disabled', [])
  const wanted = app.realMac && !disabled.includes('mac') && app.agents.list().some((a) => a.tools.includes('mac'))
  // The steps write how the protection answers; it leaves the board with the protection (or with the Mac's tools).
  if (!wanted || !healthProbes.protectedInstalled()) board.forget('mac-protection')
  if (!wanted) return board.forget('mac')
  if (Date.now() - board.macCheckedAt < MAC_RECHECK_MS) return
  board.macCheckedAt = Date.now()
  const s = await healthProbes.macAccess()
  // No helper (not a Mac, or not built): nothing is known, so nothing is said.
  if (!s.available) return board.forget('mac')
  const label: Said = { key: 'health.partMac' }
  const params = { app: s.responsible?.name?.trim() || 'Faro' }
  if (s.accessibility && s.screenRecording) board.ok('mac', label)
  else if (!s.accessibility && !s.screenRecording) board.degraded('mac', { label, detail: { key: 'health.macNoBoth' }, fix: { key: 'health.macNoBothFix', params } })
  else if (!s.accessibility) board.degraded('mac', { label, detail: { key: 'health.macNoAccessibility' }, fix: { key: 'health.macNoAccessibilityFix', params } })
  else board.degraded('mac', { label, detail: { key: 'health.macNoScreen' }, fix: { key: 'health.macNoScreenFix', params } })
}

/**
 * Brings the parts whose state is a fact that can be read now (set-up, permissions, last results kept elsewhere) up
 * to date. Called when someone looks (GET /api/health/parts, faro_status); a probe that fails changes nothing.
 */
export async function refreshHealth(app: App): Promise<HealthBoard> {
  const board = health(app.db)
  for (const probe of [probeProviders, probeConnectors, probeBanking, probePush]) quietly(() => probe(app, board))
  await probeMac(app, board).catch((e) => log.warn('health board:', e?.message ?? e))
  // Search by meaning as it stands now (the embedder the app keeps, chosen again when what it depends on changed): what
  // resolveEmbedder says of it is written as it chooses.
  await app.memoryEmbedder().catch((e) => log.warn('health board:', e?.message ?? e))
  return board
}

/** GET /api/health/parts: every part that has reported, and the ones that need something. */
export async function healthView(app: App, lang?: Lang): Promise<{ ok: boolean; parts: HealthPart[]; failing: HealthPart[] }> {
  const board = await refreshHealth(app)
  const parts = board.parts(lang)
  const failing = parts.filter((p) => p.state !== 'ok')
  return { ok: failing.length === 0, parts, failing }
}
