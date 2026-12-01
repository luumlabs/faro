import type { Db } from '../db.ts'
import { noteEmbeddingsAnswered, noteEmbeddingsFound, noteEmbeddingsPaused, notePauseOver } from '../services/health.ts'
import { log } from '../util.ts'
import { runsOut } from './types.ts'

/*
 * A provider that refuses embeddings as a whole is left alone, not asked again for each memory. Its answer is «no
 * balance» (HTTP 402) or «not with this key» (401, 403): the next request, and the one after it, get the same answer, so
 * the one-by-one fallback for a failed batch (memory/memory.ts embedPending) only multiplied the refusals (64 memories
 * every 5 minutes, ~800 failed requests an hour on the 22 Nov build). The wait starts at an hour and doubles each time
 * it refuses again, up to a day; an answer, or a new key or setting for that provider, ends it at once.
 *
 * A provider that is set up but whose key cannot be had (the Keychain lost it, a copy of the database came without it)
 * is in the same case: there is nothing to send, every memory would fail the same way and write its own line in the
 * log, so it is paused alike.
 *
 * A refusal only counts against the key and settings the request was made with: one that answers a key she has changed
 * since (it was in flight while she pasted the new one) pauses nothing, and the next request tries the new key.
 *
 * It is in memory only: a restart asks once more, and a provider that is still out of credit pauses again.
 *
 * It is also the one writer of what she is told about search by meaning (the `embeddings` part of services/health.ts),
 * as resolveEmbedder finds it: a pause, the Mac's model that could search in its place, or why that model failed.
 */

const FIRST_MS = 3_600_000
const LONGEST_MS = 24 * 3_600_000

/** The code of the failure of a request that could not be made at all, for want of the provider's key (memory/embeddings.ts). */
export const NO_KEY = 'no_key'

/**
 * A refusal of the provider as a whole, or no key to ask it with: the same for whichever memory is in the request.
 * A 429, a 5xx or a network cut may pass.
 */
export function refusesEmbeddings(e: unknown): boolean {
  const err = e as { status?: unknown; code?: unknown } | null
  const status = Number(err?.status)
  return err?.code === NO_KEY || runsOut(e) === 'out' || status === 401 || status === 403
}

export class EmbedPause {
  private pauses = new Map<string, { until: number; wait: number }>()
  /** How many times her key or settings for each provider changed (see `version`). */
  private changes = new Map<string, number>()
  private db: Db

  constructor(db: Db) {
    this.db = db
  }

  /** Whether the provider is left alone right now. */
  active(provider: string): boolean {
    const p = this.pauses.get(provider)
    return !!p && Date.now() < p.until
  }

  /**
   * Taken before a request reads the provider's key and handed back with its failure (`refused`): it tells a request
   * made with the key and settings she has now from one made before she changed them.
   */
  version(provider: string): number {
    return this.changes.get(provider) ?? 0
  }

  /**
   * An embedding request to the provider failed with `e`. Returns whether that is a refusal of the provider as a whole,
   * which pauses it (and says so once, in the log); false for anything else, which the caller handles as before. With
   * the `version` the request was made at: a refusal that answers a key or settings she has changed since is still one of
   * the provider as a whole (the caller does not try each memory alone), but it is the old key's, so it pauses nothing.
   */
  refused(provider: string, e: unknown, version?: number): boolean {
    if (!refusesEmbeddings(e)) return false
    if (version !== undefined && version !== this.version(provider)) return true
    const before = this.pauses.get(provider)
    // Another request was already in flight when the first refusal came: the same refusal, not a longer pause.
    if (before && Date.now() < before.until) return true
    const wait = Math.min(LONGEST_MS, before ? before.wait * 2 : FIRST_MS)
    this.pauses.set(provider, { until: Date.now() + wait, wait })
    // The status, not the provider's text: what a refused key gets back can quote part of the key.
    const status = Number((e as { status?: unknown } | null)?.status)
    const why = (e as { code?: unknown } | null)?.code === NO_KEY ? 'has no key to send' : `refused (${Number.isInteger(status) && status > 0 ? `HTTP ${status}` : 'no credit'})`
    log.warn(`embeddings: ${provider} ${why}; not asked again for ${wait / 3_600_000} h`)
    return true
  }

  /** The provider answered: no refusal is held against it, and whatever was said of search by meaning being paused is over. */
  worked(provider: string) {
    this.pauses.delete(provider)
    noteEmbeddingsAnswered(this.db)
  }

  /** Her key or settings for the provider changed: it is tried again at once, and the notice goes until it refuses again. */
  clear(provider: string) {
    this.changes.set(provider, this.version(provider) + 1)
    const was = this.pauses.delete(provider)
    // The notice names the paused providers: it goes when one of them is changed (resolveEmbedder says it again if
    // nothing can embed) and when none is paused here, which also drops one kept from before a restart (the pause itself
    // lives in memory only). A change to some other provider leaves it be, and so does any change the notice that her
    // Mac could search by meaning, which is not about a pause (one she put aside stays aside).
    if (was || !this.pauses.size) notePauseOver(this.db)
  }

  /**
   * Nothing can embed now (resolveEmbedder): she is told once which provider is paused, that her Mac could do it (`offer`:
   * her models cannot, and the Mac's free model is there to turn on), or why the Mac's model she turned on failed
   * (`failed`); with none of these, there is nothing to tell.
   */
  noneLeft(paused: string[], mac: { offer?: boolean; size?: string; failed?: string } = {}) {
    noteEmbeddingsPaused(this.db, paused, mac)
  }

  /**
   * An embedder was chosen (resolveEmbedder): what was said of there being none goes. A pause said of her provider goes
   * too when the Mac's model searches in its place (`onMac`); when her provider itself was chosen, its answer clears it.
   */
  found(onMac: boolean) {
    noteEmbeddingsFound(this.db, onMac)
  }
}

const pauses = new WeakMap<Db, EmbedPause>()

/** The one pause of a Faro (of its database), shared by the provider service, the embedder and memory. */
export function embedPause(db: Db): EmbedPause {
  let p = pauses.get(db)
  if (!p) {
    p = new EmbedPause(db)
    pauses.set(db, p)
  }
  return p
}
