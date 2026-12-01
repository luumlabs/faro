import type { Db } from '../db.ts'
import type { ProviderService } from '../providers/service.ts'

/*
 * Side providers (docs/jueces/20): dictation, reading aloud and web search use whichever service the person connected
 * (Venice, OpenAI, Groq…), which is not always the one an agent thinks with. Her memory is searched by meaning only
 * with the provider her main agent thinks with (memory/embeddings.ts): she asked, on 23 Nov 2026, why Faro used Venice
 * for it when she had chosen her ChatGPT plan. Her choice of provider is respected:
 *
 * - An agent she put on a model on her Mac ('local', or any provider pointed at this Mac) keeps its text on the Mac.
 * - An incognito chat keeps its text on the Mac.
 * - Her memories are embedded by her main agent's own provider, by the Mac's own model if she turned it on, or by
 *   nothing (then Faro searches them by words).
 * - If the main agent itself is on the Mac, no memory goes to a remote embedder.
 * - An embedder on the Mac (its own model, a model server on it) is not remote: nothing above holds it back.
 *
 * Where the Mac can do the work (Mac dictation and voices, search by words, DuckDuckGo instead of Venice's search),
 * it does; otherwise that feature is skipped for that text.
 */

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i

type Deps = { db: Db; providers: Pick<ProviderService, 'list'> }

/** A provider that runs on this Mac: nothing sent to it leaves the house. */
export function isOnDevice(deps: Pick<Deps, 'providers'>, providerId: string | null | undefined): boolean {
  if (!providerId) return false
  if (providerId === 'local') return true
  const p = deps.providers.list().find((x) => x.id === providerId)
  if (!p) return false
  try {
    return LOOPBACK.test(new URL(p.baseUrl).hostname)
  } catch {
    return false
  }
}

/** Whether a URL (a local speech server Ajustes points at) is on this Mac. */
export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    return LOOPBACK.test(new URL(url).hostname)
  } catch {
    return false
  }
}

export interface SideContext {
  agentId?: string | null
  conversationId?: string | null
}

/**
 * Why this text must stay on the Mac: 'incognito' (the chat is) or 'local' (its agent thinks on the Mac).
 * Undefined when a connected service may receive it.
 */
export function staysOnMac(deps: Deps, ctx: SideContext): 'incognito' | 'local' | undefined {
  let agentId = ctx.agentId ?? null
  if (ctx.conversationId) {
    const c = deps.db.get<{ agent_id: string; incognito: number }>('SELECT agent_id, incognito FROM conversations WHERE id = ?', ctx.conversationId)
    if (c?.incognito) return 'incognito'
    agentId ??= c?.agent_id ?? null
  }
  if (agentId) {
    const a = deps.db.get<{ provider: string }>('SELECT provider FROM agents WHERE id = ?', agentId)
    if (a && isOnDevice(deps, a.provider)) return 'local'
  }
  return undefined
}

/** The provider her main agent thinks with: the only one memory/embeddings.ts may embed her memories with. */
export function mainProvider(db: Pick<Db, 'get'>): string | undefined {
  return db.get<{ provider: string }>("SELECT provider FROM agents WHERE role = 'main' AND archived = 0 ORDER BY created_at LIMIT 1")?.provider
}

/** What an embedder (memory/embeddings.ts) may receive of the memory, for memory.embedPending(). */
export interface EmbedPolicy {
  /** Nothing at all: the main agent thinks on the Mac. */
  none: boolean
  /** Sensitive memories too: the embedder is the main agent's own provider. */
  sensitive: boolean
  /** Agents on the Mac: what they learned, or keep for themselves, is not sent. */
  onDeviceAgents: string[]
}

/**
 * What the embedder may be given. One on this Mac (`onDevice`: the Mac's own model, a model server on it) keeps it all
 * on the Mac, so the rules that keep text on the Mac allow it everything they guard; a remote one gets only what her
 * choice of provider lets it.
 */
export function embedPolicy(deps: Deps, embedderModel: string | undefined, onDevice = false): EmbedPolicy {
  if (onDevice) return { none: false, sensitive: true, onDeviceAgents: [] }
  const embedderProvider = embedderModel?.split('/')[0]
  const agents = deps.db.all<{ id: string; provider: string; role: string }>('SELECT id, provider, role FROM agents WHERE archived = 0')
  const main = agents.find((a) => a.role === 'main')
  const onDeviceAgents = agents.filter((a) => isOnDevice(deps, a.provider)).map((a) => a.id)
  if (main && isOnDevice(deps, main.provider)) return { none: true, sensitive: false, onDeviceAgents }
  return { none: false, sensitive: !!main && !!embedderProvider && main.provider === embedderProvider, onDeviceAgents }
}
