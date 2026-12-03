/*
 * «Donde lo dejaste»: what she was writing waits for her (plan §4, mac → motion). Each conversation keeps its
 * half-written words in `localStorage` (`faro.draft.<conversationId>`), so going to Hoy and back, ⌘[, a reload or
 * a relaunch never loses them. The Composer reads (and fits) on mount, writes on change and clears after a send.
 *
 * Rules: at most 50 drafts (the oldest go first), none older than 30 days, and never anything from an incognito
 * chat. Writes are debounced (300 ms) but a read always sees the latest words, even before they reach the disk,
 * and they are flushed when the page hides. With no `localStorage` (or a full one) the drafts still live in memory
 * for the session. Any string works as a key: a chat with no conversation yet can use `new:<agentId>`.
 *
 * Only pure imports: the store's tests run in Node (ui/test/borradores.test.ts).
 */

import { draftMayHoldSecret, isVaultSecretText } from '../../../shared/vault-chat.ts'

export interface DraftStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  key(index: number): string | null
  readonly length: number
}

const PREFIX = 'faro.draft.'
// Identifiers only. Survives reload so a private draft cannot reappear before asks finish loading.
const PRIVATE_KEY = 'faro.drafts.private-conversations'
export const DRAFT_LIMIT = 50
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const DRAFT_DEBOUNCE_MS = 300

export interface DraftSelection {
  start: number
  end: number
  direction: 'forward' | 'backward' | 'none'
}

function validSelection(range: DraftSelection | undefined, length: number): range is DraftSelection {
  return !!range && Number.isInteger(range.start) && Number.isInteger(range.end) &&
    range.start >= 0 && range.start <= range.end && range.end <= length &&
    ['forward', 'backward', 'none'].includes(range.direction)
}

interface Stored {
  selection?: DraftSelection
  /** Actual conversation that owns the text when a unified editor stores it under a separate key. */
  owner?: string
  unsent?: string | true
  /** The words. */
  t: string
  /** When they were last written (ms). */
  at: number
}

function parse(raw: string | null): Stored | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<Stored>
    if (typeof v?.t !== 'string' || typeof v.at !== 'number') return null
    return { t: v.t, at: v.at, owner: typeof v.owner === 'string' ? v.owner : undefined,
      unsent: typeof v.unsent === 'string' || v.unsent === true ? v.unsent : undefined,
      selection: validSelection(v.selection, v.t.length) ? v.selection : undefined }
  } catch {
    return null
  }
}

/**
 * A draft store over any storage, with its own clock and timers (the tests give it fakes). The app uses the one
 * below, over `localStorage`.
 */
export function createDrafts(opts: {
  storage?: () => DraftStorage | null
  now?: () => number
  debounceMs?: number
}) {
  const storage = opts.storage ?? (() => null)
  const now = opts.now ?? Date.now
  const debounceMs = opts.debounceMs ?? DRAFT_DEBOUNCE_MS
  /** Words not yet on the disk, by key: what a read sees first. */
  const pending = new Map<string, { text: string; owner: string; selection?: DraftSelection; timer: ReturnType<typeof setTimeout> }>()
  /** The memory copy, for a session with no usable storage. */
  const memory = new Map<string, Stored>()
  let swept = false
  let blocked = new Set<string>()

  const store = () => {
    try {
      return storage()
    } catch {
      return null
    }
  }
  try {
    const ids = JSON.parse(store()?.getItem(PRIVATE_KEY) ?? '[]')
    if (Array.isArray(ids)) blocked = new Set(ids.filter((id): id is string => typeof id === 'string'))
  } catch {}

  const isDraftBlocked = (id: string | null | undefined) => !!id && blocked.has(id)

  function setBlockedConversations(ids: Iterable<string>) {
    blocked = new Set(ids)
    // Cancel pending timers and remove both disk and memory copies, including unmounted conversations.
    if (blocked.size) forgetOwners(blocked)
    try {
      if (blocked.size) store()?.setItem(PRIVATE_KEY, JSON.stringify([...blocked]))
      else store()?.removeItem(PRIVATE_KEY)
    } catch {}
  }

  function keys(s: DraftStorage): string[] {
    const out: string[] = []
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i)
      if (k?.startsWith(PREFIX)) out.push(k)
    }
    return out
  }

  /** Drops what is too old and, past the limit, the oldest drafts. Runs once on first use and on every write. */
  function sweep(s: DraftStorage | null) {
    const t = now()
    const all: { key: string; at: number }[] = []
    if (s) {
      for (const k of keys(s)) {
        const v = parse(s.getItem(k))
        if (!v || t - v.at > DRAFT_TTL_MS) s.removeItem(k)
        else all.push({ key: k, at: v.at })
      }
    }
    for (const [id, v] of memory) {
      if (t - v.at > DRAFT_TTL_MS) memory.delete(id)
      else if (!s) all.push({ key: PREFIX + id, at: v.at })
    }
    if (all.length <= DRAFT_LIMIT) return
    all.sort((a, b) => a.at - b.at)
    for (const { key } of all.slice(0, all.length - DRAFT_LIMIT)) {
      s?.removeItem(key)
      memory.delete(key.slice(PREFIX.length))
    }
  }

  function persist(id: string, text: string, owner = id, unsent?: string | true, selection?: DraftSelection, at = now()) {
    if (isDraftBlocked(owner) || isDraftBlocked(id) || isVaultSecretText(text)) text = ''
    const s = store()
    if (!text.trim()) {
      memory.delete(id)
      try {
        s?.removeItem(PREFIX + id)
      } catch {}
      return
    }
    const v: Stored = { t: text, at, ...(selection && { selection }), ...(owner !== id && { owner }), ...(unsent && { unsent }) }
    storeEntry(id, v, true)
  }

  function storeEntry(id: string, v: Stored, prune: boolean) {
    const s = store()
    if (!s) {
      memory.set(id, v)
      if (prune) sweep(null)
      return
    }
    try {
      s.setItem(PREFIX + id, JSON.stringify(v))
      memory.delete(id)
    } catch {
      // Full: make room and try once more; if it still fails, the memory copy holds it for the session.
      try {
        sweep(s)
        s.setItem(PREFIX + id, JSON.stringify(v))
        memory.delete(id)
      } catch {
        memory.set(id, v)
      }
    }
    if (prune) {
      try { sweep(s) } catch {}
    }
  }

  function readEntry(id: string | null | undefined, incognito = false, owner = id): Stored | undefined {
    if (!id || incognito) return undefined
    if (isDraftBlocked(owner) || isDraftBlocked(id)) { clearDraft(id); return undefined }
    const p = pending.get(id)
    if (p) return { t: p.text, owner: p.owner, selection: p.selection, at: now() }
    const s = store()
    if (!swept) {
      swept = true
      try {
        sweep(s)
      } catch {}
    }
    let v: Stored | null = memory.get(id) ?? null
    try {
      if (!v && s) v = parse(s.getItem(PREFIX + id))
    } catch {}
    if (!v) return undefined
    if (now() - v.at > DRAFT_TTL_MS) {
      memory.delete(id)
      try {
        s?.removeItem(PREFIX + id)
      } catch {}
      return undefined
    }
    if (isDraftBlocked(v.owner) || isVaultSecretText(v.t)) { clearDraft(id); return undefined }
    return v
  }

  function readDraft(id: string | null | undefined, incognito = false, owner = id): string {
    return readEntry(id, incognito, owner)?.t ?? ''
  }

  function selectDraft(id: string | undefined, incognito: boolean, owner: string | undefined, text: string, selection: DraftSelection) {
    if (!id || !owner || !text || !validSelection(selection, text.length)) return
    const entry = readEntry(id, incognito, owner)
    if (!entry || entry.t !== text) return
    const old = entry.selection
    if (old?.start === selection.start && old.end === selection.end && old.direction === selection.direction) return
    const edit = pending.get(id)
    if (edit) edit.selection = selection
    // A range changes no text, age or membership. Moving the caret never scans other drafts.
    else storeEntry(id, { ...entry, selection }, false)
  }

  function writeDraft(id: string | null | undefined, incognito: boolean, text: string, owner = id) {
    // While she types, also a value that may be on its way right after its label («password hunte»).
    if (isDraftBlocked(owner) || isDraftBlocked(id) || draftMayHoldSecret(text)) { clearDraft(id); return }
    if (!id || !owner || incognito) return
    const p = pending.get(id)
    if (p) clearTimeout(p.timer)
    const timer = setTimeout(() => {
      const selection = pending.get(id)?.selection
      pending.delete(id)
      persist(id, text, owner, undefined, selection)
    }, debounceMs)
    pending.set(id, { text, owner, timer })
  }

  function clearDraft(id: string | null | undefined) {
    if (!id) return
    const p = pending.get(id)
    if (p) clearTimeout(p.timer)
    pending.delete(id)
    persist(id, '')
  }

  function storedEntries() {
    const entries = new Map<string, Stored>()
    try {
      const s = store()
      if (s) for (const key of keys(s)) {
        const value = parse(s.getItem(key))
        if (value) entries.set(key.slice(PREFIX.length), value)
      }
    } catch {}
    for (const [key, value] of memory) entries.set(key, value)
    return entries
  }

  function forgetOwners(owners: Set<string>) {
    for (const [key, value] of storedEntries()) if (owners.has(key) || (value.owner && owners.has(value.owner))) clearDraft(key)
    for (const [key, value] of pending) if (owners.has(key) || owners.has(value.owner)) clearDraft(key)
  }

  function forgetConversationDrafts(id: string) {
    forgetOwners(new Set([id]))
  }

  /** Older clients saved an unscoped draft. Only the known trunk can donate its old draft to the unified view. */
  function migrateTrunkDraft(trunk: string, view: string, owner: string) {
    if (trunk === view || isDraftBlocked(owner) || readDraft(view)) return false
    const entry = readEntry(trunk)
    if (!entry?.t) return false
    persist(view, entry.t, owner, entry.unsent, entry.selection, entry.at)
    clearDraft(trunk)
    return true
  }

  /** «Borrar todo»: no draft is left, on the disk or in memory (the private-conversations list goes too). */
  function clearAllDrafts() {
    for (const p of pending.values()) clearTimeout(p.timer)
    pending.clear()
    memory.clear()
    blocked = new Set()
    try {
      const s = store()
      if (!s) return
      for (const k of keys(s)) s.removeItem(k)
      s.removeItem(PRIVATE_KEY)
    } catch {}
  }

  /**
   * Her words from a message that did not go (A210): the bubble and its payload live only on this screen, and a
   * relaunch would lose them, so they wait in the field's draft. Written at once (the page may be about to go),
   * only when the field has nothing of hers, never for a secret, an incognito or a private conversation.
   */
  function keepUnsent(id: string | null | undefined, incognito: boolean, text: string, owner = id, requestId?: string) {
    if (!id || !owner || incognito || isDraftBlocked(owner) || isDraftBlocked(id) || isVaultSecretText(text) || !text.trim() || readDraft(id)) return
    persist(id, text, owner, requestId ?? true)
  }

  /** The message that did not go was sent after all, or taken away: its words leave the draft, if they are still the draft. */
  function releaseUnsent(id: string | null | undefined, text: string, requestId?: string) {
    if (!id || !text) return
    for (const [key, value] of storedEntries()) {
      if (value.unsent && (value.unsent === true || value.unsent === requestId) && (value.owner ?? key) === id && value.t === text && !pending.has(key)) clearDraft(key)
    }
  }

  /** Writes every pending draft now (the page is hiding, or a test). */
  function flushDrafts() {
    for (const [id, p] of [...pending]) {
      clearTimeout(p.timer)
      pending.delete(id)
      persist(id, p.text, p.owner, undefined, p.selection)
    }
  }

  return { readDraft, readEntry, selectDraft, writeDraft, clearDraft, migrateTrunkDraft, forgetConversationDrafts, clearAllDrafts, keepUnsent, releaseUnsent, flushDrafts, isDraftBlocked, setBlockedConversations, blockedConversations: () => [...blocked] }
}

const drafts = createDrafts({
  storage: () => (typeof localStorage === 'undefined' ? null : localStorage),
})

/** Her half-written words in this conversation ('' if none, or if it is incognito). */
export const readDraftEntry = drafts.readEntry
export const selectDraft = drafts.selectDraft
export const readDraft = drafts.readDraft
/** Keeps her words (debounced 300 ms); empty words delete the draft. Incognito keeps nothing. */
export const writeDraft = drafts.writeDraft
/** Forgets the draft at once (after a successful send). */
export const clearDraft = drafts.clearDraft
export const migrateTrunkDraft = drafts.migrateTrunkDraft
export const forgetConversationDrafts = drafts.forgetConversationDrafts
export const clearAllDrafts = drafts.clearAllDrafts
export const keepUnsent = drafts.keepUnsent
export const releaseUnsent = drafts.releaseUnsent
export const flushDrafts = drafts.flushDrafts
export const isDraftBlocked = drafts.isDraftBlocked
export const setBlockedConversations = drafts.setBlockedConversations
export const blockedConversations = drafts.blockedConversations

if (typeof addEventListener === 'function') {
  // Quitting, reloading or hiding the window: what is still pending reaches the disk.
  addEventListener('pagehide', flushDrafts)
  if (typeof document !== 'undefined')
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flushDrafts())
}
