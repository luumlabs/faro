import type { ProviderService } from '../providers/service.ts'
import { postWithRetry } from '../providers/http.ts'
import { embeddingCostUsd } from '../providers/side-prices.ts'
import { ProviderError, type ProviderConfig } from '../providers/types.ts'
import { NO_KEY } from '../providers/embed-pause.ts'
import { isLoopbackUrl } from '../services/side-providers.ts'

/**
 * Semantic memory search. Her memories are embedded by one model at a time, chosen in this order:
 *
 *   (a) the provider her main agent thinks with, when it offers embeddings and is not paused: bge-m3 on Venice
 *       (multilingual, handles Spanish/English mixes well), OpenAI's, or a bge-m3 her own model server on this Mac
 *       already has (her main agent on Ollama);
 *   (b) otherwise the Mac's own model (services/local-embeddings.ts), when she turned it on and it is ready;
 *   (c) otherwise none: Faro searches her memory by words.
 *
 * Never any other provider: her memories never go to a service she did not choose for Faro. Each model's vectors are
 * kept under its own name (memory/memory.ts embeds again what another model embedded, and a search compares only
 * vectors of one model). Vectors are normalized and stored as Float32 blobs in SQLite; a personal memory is a few
 * thousand items, so exact cosine search in JS is fast enough.
 */
const MODELS: Record<string, string> = {
  venice: 'text-embedding-bge-m3',
  openai: 'text-embedding-3-small',
}

/** bge-m3 as a model server names it: «bge-m3», «bge-m3:latest», «bge-m3:567m» (Ollama). */
const LOCAL_BGE_M3 = /^bge-m3(:[\w.-]+)?$/i

export interface EmbedOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** 1 = no retries (a query at the start of a turn must not wait). */
  attempts?: number
}

export interface Embedder {
  model: string
  /**
   * What it is given never leaves this Mac (the Mac's own model, a model server on it): the rules that keep text on
   * the Mac (services/side-providers.ts) do not hold it back. A remote embedder never says so.
   */
  onDevice?: boolean
  embed(texts: string[], opts?: EmbedOptions): Promise<Float32Array[]>
  /**
   * It has something to start before it answers (the Mac's model after a pause or a restart: its file checked, its
   * worker loading the model): for how many ms that start has been under way, 0 when the next question would begin it.
   * Undefined when it answers at once (memory/memory.ts gives a question that starts it a few seconds more).
   */
  starting?(): number | undefined
  /** She may search soon: what it has to start, it starts now (or keeps running), so her question does not wait for it. */
  warm?(): void
}

/** The Mac's own model as resolveEmbedder weighs it (services/local-embeddings.ts choice()). */
export interface MacEmbedding {
  /** This Mac can run it (Apple silicon, the runtime in Faro). */
  supported: boolean
  /** She turned it on (memory.localEmbeddings). */
  on: boolean
  /** Its embedder, once it is downloaded: undefined while it is not. */
  embedder?: Embedder
  /** Why it could not be made ready, in her language. */
  failed?: string
  /** What it takes on her Mac («635 MB»), said when it is offered. */
  size?: string
}

export function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
}

export function fromBlob(b: Uint8Array): Float32Array {
  const copy = new Uint8Array(b)
  return new Float32Array(copy.buffer)
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0
  for (let i = 0; i < a.length && i < b.length; i++) dot += a[i]! * b[i]!
  return dot
}

function normalize(v: number[]): Float32Array {
  let norm = 0
  for (const x of v) norm += x * x
  norm = Math.sqrt(norm) || 1
  return Float32Array.from(v, (x) => x / norm)
}

/**
 * The model her main agent's provider embeds with, if any. Her model server on this Mac (`local`) does when it has a
 * bge-m3 (its list of models says so); one she pointed at another machine does not count as this Mac.
 */
async function ownModel(providers: ProviderService, main: string): Promise<string | undefined> {
  if (MODELS[main]) return MODELS[main]
  if (main !== 'local') return undefined
  const status = providers.list().find((p) => p.id === main)
  if (!status || !isLoopbackUrl(status.baseUrl)) return undefined
  try {
    return (await providers.models('local')).map((m) => m.id).find((id) => LOCAL_BGE_M3.test(id))
  } catch {
    // Not answering now: nothing to embed with there now.
    return undefined
  }
}

/**
 * The embedder for her memories now: (a) her main agent's provider, (b) the Mac's model, (c) none (see above). `main`
 * is the provider her main agent thinks with (services/side-providers.ts mainProvider); `mac`, what the Mac's own model
 * can do (left out, it is not weighed). A provider that refused (no credit, or its key) is left alone for a while
 * (providers/embed-pause.ts) and no other provider takes its place.
 *
 * What she is told (the `embeddings` part of the health board, written by the pause): that search by meaning is paused,
 * when her provider refused and nothing else can; once, calmly, that her Mac can do it with a free model, when none of
 * her models can and her Mac could; why it failed, when she turned it on and it could not be made ready. Nothing while
 * it comes down, nor on a Mac that cannot run it.
 */
export async function resolveEmbedder(providers: ProviderService, main: string | undefined, mac?: MacEmbedding): Promise<Embedder | undefined> {
  const pause = providers.embedPause
  const paused: string[] = []
  const status = main ? providers.list().find((p) => p.id === main) : undefined
  const usable = !!status?.enabled && !!status.configured
  const model = main && usable ? await ownModel(providers, main) : undefined
  if (main && model) {
    if (pause.active(main)) paused.push(status!.label)
    else {
      pause.found(false)
      return providerEmbedder(providers, main, model)
    }
  }
  if (mac?.on && mac.embedder) {
    // Her provider's pause no longer keeps her from searching by meaning: nothing to tell her.
    pause.found(true)
    return mac.embedder
  }
  // The Mac's model is offered only where her main agent's model works and cannot embed, and the Mac can run it.
  const offer = !!mac?.supported && !mac.on && (paused.length > 0 || (usable && !model))
  pause.noneLeft(paused, { offer, ...(mac?.size ? { size: mac.size } : {}), ...(mac?.on && mac.failed ? { failed: mac.failed } : {}) })
  return undefined
}

/** Her main agent's provider, through its own /embeddings: read its key at each call, paused as a whole when it refuses. */
function providerEmbedder(providers: ProviderService, provider: string, model: string): Embedder {
  const pause = providers.embedPause
  const onDevice = provider === 'local'
  return {
    model: `${provider}/${model}`,
    ...(onDevice ? { onDevice } : {}),
    async embed(texts, opts = {}) {
      // The app keeps an embedder for five minutes: one made before she switched the provider off («En pausa») or
      // disconnected it sends her words nowhere now; every text would get the same answer (`whole`).
      const status = providers.list().find((p) => p.id === provider)
      if (!status?.enabled || !status.configured) throw Object.assign(new ProviderError(`${provider} is switched off`, undefined, false, 'provider_off'), { whole: true })
      // Nor one made before the provider refused.
      if (pause.active(provider)) throw new ProviderError(`${provider} is paused: it refused embeddings earlier`, 402, false, 'embedding_paused')
      // Taken before the key is read: a refusal that answers a key she has changed since pauses nothing.
      const version = pause.version(provider)
      // Read at each call, not when this embedder was made: the key she pastes for a provider that refused ends its
      // pause (providers/embed-pause.ts) and has to be the one sent, not the old one an embedder from before still holds.
      let cfg: ProviderConfig
      try {
        cfg = await providers.config(provider)
      } catch {
        // Set up, but its key cannot be had (the Keychain lost it, a copy of the database came without it, the store does
        // not answer): nothing can be sent, and each memory would fail the same way with a line of its own in the log.
        // So it pauses the provider as a refusal does, and the key she pastes ends it. The failure is named here, not
        // with the store's own words: those can quote part of what the store holds.
        const e = new ProviderError(`${provider} has no key to send`, undefined, false, NO_KEY)
        pause.refused(provider, e, version)
        throw e
      }
      // Her model server moved away from this Mac since: what was to stay on the Mac is not sent there.
      if (onDevice && !isLoopbackUrl(cfg.baseUrl)) throw new ProviderError(`${provider} is not on this Mac any more`, undefined, false)
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000)
      let res: Response
      try {
        res = await postWithRetry(
          `${cfg.baseUrl.replace(/\/$/, '')}/embeddings`,
          {
            headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
            body: JSON.stringify({ model, input: texts }),
            signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
          },
          undefined,
          opts.attempts ?? 4,
        )
      } catch (e) {
        pause.refused(provider, e, version)
        throw e
      }
      const body: any = await res.json()
      // What it cost counts against her caps (it is only written down: embedding is never refused).
      const tokens = Number(body.usage?.total_tokens ?? body.usage?.prompt_tokens) || Math.ceil(texts.join('').length / 4)
      providers.budget.record({ provider, model, purpose: 'embedding', costUsd: embeddingCostUsd(provider, tokens) })
      pause.worked(provider)
      return (body.data ?? []).sort((a: any, b: any) => a.index - b.index).map((d: any) => normalize(d.embedding))
    },
  }
}
