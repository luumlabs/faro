import type { App } from '../app.ts'
import type { Agent, ToolGroup } from '../agents/agents.ts'
import type { Action } from '../gate/policy.ts'
import type { ImagePart, ToolSpec } from '../providers/types.ts'
import type { VisualPayload } from './visual-schema.ts'
import { toolEffect, toolNext, toolOutcome, type ToolEffect, type ToolNext, type ToolOutcome } from '../../../shared/tool-outcome.ts'

export interface ToolContext {
  app: App
  agent: Agent
  conversationId: string
  runId: string
  /** Host-owned assistant message and tool call. Only the chat runtime can resume its pending research. */
  researchCall?: { messageSeq: number; callId: string; restoring?: true; checkpointOpened?: true }
  signal: AbortSignal
  /** Delegation depth: 0 for a person's request, +1 per task hop (agent_task_create). */
  depth: number
  /** Last authenticated mac/iphone message actually consumed by this turn. Never supplied by a tool/model. */
  humanMessageId?: string
  /** Stable original instruction/task occurrence, including continuations; prevents a second uncertain charge. */
  paymentIntentId?: string
  /** True once this run has read untrusted content (web pages, emails, MCP output). */
  tainted: boolean
  /**
   * Outside content reached this turn with her words or after them: a document on her message (or on one taken in
   * while it worked), a tainted notice from another agent or a board in its <contexto>, the result of an approved
   * step, or a tool of this turn that returned some. `tainted` says it of the whole conversation, for good; this is
   * what a guard that acts only on her own untainted request reads (tools/self.ts readOutsideThisTurn). Set by the
   * runtime (agents/runtime.ts), never from a tool's arguments.
   */
  readOutside?: boolean
  /** How the Action Gate let this call through: the approval or standing rule behind it. */
  grant?: { approvalId: string | null; ruleId: string | null }
  /** What was described and judged; run() must act on exactly this (same site, same amount). */
  action?: import('../gate/policy.ts').Action
  /** Handoff and verification reads never reopen a page that disappeared while being checked. */
  browserNoReopen?: boolean
  /** This handoff is her one retry of a rejected verification (browser_verification reloaded the page). Never read from model arguments. */
  verificationRetry?: boolean
  /** A scheduled task or delegation, with nobody watching the screen. */
  background?: boolean
  /**
   * This turn is part of something Faro started by itself (a routine, a look, work handed on
   * from one of those), not of a message or a decision of hers: what started it. It travels with the work: what
   * this turn hands another agent is Faro's own too (agents/runtime.ts unattended).
   */
  alone?: import('../services/vigia.ts').UnattendedKind
  /** A proactive background pass (the vigía, a check): it only looks (gate/background.ts). */
  pass?: boolean
  /** The delegated task this run works on (agents/dispatch.ts): its id, root and the chain above it. */
  task?: import('../agents/dispatch.ts').TaskRun
  /** Tool groups this run may use (a task's attenuated capability); undefined = the agent's own. */
  cap?: string[]
  /**
   * What this run works on came from an incognito chat (a task, a routine, a message or a board post written there):
   * nothing of it is kept, as in the incognito chat itself (docs/hermes/04-diseno.md §9.7).
   */
  incognito?: boolean
}

/**
 * A question only Faro's code may put to her, because her yes to it does something a model's wording must not be
 * able to steer (installing software on her Mac). The runtime ends the turn with exactly `text` as the agent's
 * reply — no words of the model after the step — and tells `asked` which message carries it, so the tool can tie
 * her answer to that message and to nothing else (agents/runtime.ts putQuestion).
 */
export interface ToolQuestion {
  /** What is being asked, as a fixed word kept on the message (meta.question): a yes right after it is its answer. */
  kind: string
  text: string
  asked: (message: { id: string; seq: number }) => void
}

export interface ToolResult {
  content: string
  /** Host-only revision of a skill read. Kept with the receipt, removed before replaying messages to any model. */
  skillRead?: { skillId: string; path: string; hash: string }
  /** Host/tool evidence, not inferred from model prose. Stored and sent to every client with the receipt. */
  outcome?: ToolOutcome
  /**
   * What the step reached (docs/proactividad-v3.md §2): `observed` = a change was seen, never «it did what you wanted»;
   * `unknown` = it may have been sent and could not be checked. Absent is legacy/unspecified, never proof of success.
   */
  effect?: ToolEffect
  /** What must happen next (observe before repeating, ask the person, report…). Absent = not declared. */
  next?: ToolNext
  /** Screenshots and other images the model should see (only sent to vision models). */
  images?: ImagePart[]
  /** Marks the run as having read untrusted content. */
  tainted?: boolean
  /** What it returns was written from an incognito chat (a task's result): the rest of the run keeps nothing. */
  incognito?: boolean
  /**
   * What it returns carries of her bank data (1 balances, 2 movements): the conversation carries it from then on, and
   * what is written from there goes only to an agent with that access (services/bank-context.ts).
   */
  bank?: number
  /** Shown to the person in the chat (e.g. a generated image) but not sent to the model. */
  attachments?: ImagePart[]
  /** A validated chart board or slide deck drawn in the chat (stored in the tool message's meta.visual). */
  visual?: VisualPayload
  /**
   * Pictures of what the agent has in front of it (its browser's page, an app's window) that `visual` keeps for her
   * (stored in meta.captures): when a turn saw a key on that page they leave with the screenshots it took.
   */
  captures?: string[]
  /**
   * Ends the turn: the next model call goes without tools and its sentence closes the turn (agents/runtime.ts).
   * A browser handoff that outlived its short wait sets it: the person holds the window, and her «Listo, sigue»
   * continues the agent in a turn of its own (services/handoff.ts).
   */
  endTurn?: boolean
  /** The turn ends on this question, written by code (ToolQuestion). */
  question?: ToolQuestion
  /**
   * The site Faro's browser was on in this step, as the browser reported it (its origin; never the page's words). Kept
   * with the step (meta.page): what services/own-activity.ts reads as Faro's own visits.
   */
  page?: string
  /**
   * Verified result URLs returned by a successful `web_search` (citations or search-engine links only; never errors,
   * denials or LLM prose). Stored in `meta.searchUrls` so provenance only trusts real search-engine results.
   */
  redditComments?: import('./reddit-citations.ts').ArchivedComment[]
  redditWithdrawals?: string[]
  searchUrls?: string[]
}

/** Old clients only recognize textual failure prefixes. Keep them truthful alongside the optional contract. */
export function toolResultMessage(result: ToolResult): { content: string; meta?: Record<string, unknown> } {
  const outcome = toolOutcome(result.outcome)
  const effect = toolEffect(result.effect)
  const next = toolNext(result.next)
  const prefix = outcome === 'blocked' ? 'No pude completar este paso. ' : outcome === 'unverified' ? 'No pude confirmar el resultado de este paso. ' : ''
  // Existing consumers use Error as their failure marker; preserve it when the tool already returned one.
  const content = prefix && !result.content.startsWith(prefix) ? /^Error\b/.test(result.content) ? `${result.content}\n${prefix.trim()}` : prefix + result.content : result.content
  const meta = {
    ...(result.skillRead ? { skillRead: result.skillRead } : {}),
    ...(result.visual ? { visual: result.visual } : {}),
    ...(result.captures?.length ? { captures: result.captures } : {}),
    ...(outcome ? { outcome } : {}),
    ...(effect ? { effect } : {}),
    ...(next ? { next } : {}),
    ...(typeof result.page === 'string' && result.page ? { page: result.page } : {}),
    ...(result.redditComments ? { redditComments: result.redditComments } : {}),
    ...(result.redditWithdrawals?.length ? { redditWithdrawals: result.redditWithdrawals } : {}),
    ...(Array.isArray(result.searchUrls) && result.searchUrls.length ? { searchUrls: result.searchUrls } : {}),
  }
  return { content, ...(Object.keys(meta).length ? { meta } : {}) }
}

export interface Tool<A = any> {
  name: string
  group: ToolGroup
  description: string
  parameters: Record<string, unknown>
  /**
   * Reading and tidying its own skills is not an action: it never asks (docs/hermes/04-diseno.md §5.1). Honoured only
   * for the three skill tools (skills/tools.ts isSkillTool compares by identity): a plugin or MCP tool saying it is
   * ignored.
   */
  quiet?: true
  /**
   * Arguments that carry a secret (a provider's key the agent fetched for her). The call runs with them and is kept
   * without them: the history, the apps and what a provider replays only ever hold the mask (secret-args.ts), and a
   * call that carries one never waits on an approval card, which would keep its arguments on disk.
   */
  secretArgs?: readonly string[]
  /** Server-side description of the effect; this, not the model's words, is what approvals show. */
  describe(args: A, ctx: ToolContext): Action | Promise<Action>
  run(args: A, ctx: ToolContext): Promise<ToolResult>
}

export function obj(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

export const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra })
export const num = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'number', description, ...extra })
export const bool = (description: string) => ({ type: 'boolean', description })

/** The ordered tool definitions supplied to provider adapters. */
export function specs(tools: Tool[]): ToolSpec[] {
  return tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
}

export function defineTool<A>(tool: Tool<A>): Tool<A> {
  return tool
}

export class ToolError extends Error {}
