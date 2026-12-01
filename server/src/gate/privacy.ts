import { lstatSync, readdirSync, rmSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../db.ts'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { containedIn, detectSecret, terms } from '../memory/memory.ts'
import { sensitiveCategory } from '../memory/sensitive.ts'
import { delicateLeak } from '../memory/scope.ts'
import { loadedSkills } from '../skills/leak.ts'
import { exportSkills } from '../skills/store.ts'
import { BACKUP_DIR } from '../services/backups.ts'
import { workRoot } from '../tools/seatbelt.ts'
import { stopShellProcesses } from '../tools/mac.ts'
import { forgetIncognitoSites } from '../tools/provenance.ts'
import { clearCodeMemory } from '../services/codes.ts'
import { dropUploadCopies } from '../tools/upload-copies.ts'
import { log, now, parseJson, sleep } from '../util.ts'
import { language, say, sayAll } from '../i18n/index.ts'

/**
 * "Tu privacidad": the two promises that are actions. Export hands the person everything Faro keeps about them
 * (never a secret: keys and vault items live in the Keychain and are not read here). Erase deletes it, after a
 * typed phrase plus Touch ID on the Mac or a Face ID signature over a one-time nonce on the phone.
 */

/** What the person types to confirm, in Spanish; compared trimmed and case-insensitively (ERASE_PHRASES: every language). */
export const ERASE_PHRASE = 'borrar todo'
/** The phrase in each language Faro speaks («borrar todo», «erase everything»): any of them confirms. */
export const erasePhrases = () => sayAll('privacy.frase')
/** The phrase in her language now, for the message that asks for it. */
export const erasePhrase = () => say('privacy.frase')

/** Exactly what a phone signs with Face ID to erase everything; the nonce comes from /api/rules/nonce. */
export function eraseMessage(nonce: string) {
  return `faro-erase:v1:${nonce}`
}

export function erasePhraseOk(input: unknown) {
  if (typeof input !== 'string') return false
  const typed = input.trim().toLocaleLowerCase(language().locale)
  return typed === ERASE_PHRASE || erasePhrases().includes(typed)
}

/**
 * Which table of «Borrar todo» (ERASED_TABLES, and the Cofre's vault_items) is in the export, and under which key: a
 * test requires every one of them to be here or in NOT_EXPORTED with its reason, so the two lists cannot drift apart.
 */
export const EXPORTED_TABLES: Record<string, string> = {
  faro_calendar_records: 'calendar',
  standing_instructions: 'standingInstructions',
  settings_history: 'settingsHistory',
  collaboration_grants: 'collaborationGrants', collaboration_requests: 'collaborations',
  agent_messages: 'agentMessages', agent_artifacts: 'agentArtifacts', agent_tasks: 'agentTasks', board_posts: 'boards', board_members: 'boards', boards: 'boards', agent_audit: 'agentAudit', agent_grants: 'agentGrants',
  banking_reviews: 'bankingReviews',
  proactive_decisions: 'proactivity', messages: 'conversations', episodes: 'episodes', conversations: 'conversations',
  memory_categories: 'memoryCategories', memories: 'memories', entities: 'people', profile: 'profile',
  user_dossier_nodes: 'dossier', user_dossier_edges: 'dossier', user_research_runs: 'dossier',
  skill_files: 'skills', skill_events: 'skills', skills: 'skills',
  briefs: 'briefs', tasks: 'tasks', rules: 'rules', approvals: 'approvals', notifications: 'notifications', activity: 'activity', ledger: 'ledger',
  presence: 'presence', asks: 'asks', checks: 'checks', automation_proposals: 'automationProposals', agent_suggestions: 'agentSuggestions', background_runs: 'backgroundRuns',
  vault_items: 'vault', vault_use: 'vault',
}

/** The tables of «Borrar todo» the export leaves out, and why (what each is, and where what matters in it already is). */
export const NOT_EXPORTED: Record<string, string> = {
  faro_calendar_mutations: 'sync bookkeeping of the calendar; the events are in calendar',
  faro_calendar_meta: 'sync bookkeeping of the calendar',
  calendar_event_receipts: 'receipts that stop an event from being created twice',
  agent_threads: 'which conversation a delegated task ran in; the tasks and their messages are in agentTasks',
  banking_review_research: 'one-way hashes of what the review researched; no words',
  run_queue: 'what is waiting its turn to run: it is in the conversation once it runs',
  vault_create_requests: 'pending proposals to save something in the Cofre; what she accepted is in vault',
  memory_scope_changes: 'ids and times of when a memory\'s audience changed',
  memory_evidence: 'one-way source hashes that prevent counting the same evidence twice; the fact and its evidence are in memories',
  memory_tombstones: 'one-way hashes of facts she told Faro to forget, kept so they are not learned again; no words',
  skill_tombstones: 'one-way hashes of skills she deleted; no words',
  notice_deliveries: 'which device already got which notice',
  nonces: 'one-time numbers that expire in minutes',
  payment_trust_turns: 'internal marks that tie a payment to the message that asked for it',
  payment_attempts: 'idempotency keys that tie a payment request to its line in ledger',
  banking_review_answer_receipts: 'receipts that stop an answer from being applied twice; the answer is in asks',
  ask_followups: 'which question followed which; the questions are in asks',
  ask_reply_policy: 'how a question may be answered (a mark, not content)',
  vault_edit_proposals: 'pending proposals to change an item of the Cofre',
  ask_human_answers: 'the structured copy of each answer, which is in asks',
  branch_meta: 'branch routing metadata; the conversations and messages are in conversations',
  branch_bridges: 'cross-branch context link receipts; the conversations and messages are in conversations',
}

/** Messages are read this many at a time: the history is never all in memory (exportChunks). */
const MESSAGE_PAGE = 200

/** One message as the export shows it. */
function messageView(m: Record<string, any>) {
  return {
    role: m.role,
    content: m.content,
    source: m.source,
    ...(m.tool_name ? { tool: m.tool_name } : {}),
    ...(m.images ? { images: parseJson<{ id: string }[]>(m.images, []).map((i) => i.id) } : {}),
    // The documents she attached, by name: like the pictures, the export says they were there, not what they hold.
    ...(m.files ? { files: parseJson<{ id: string; name: string; size: number }[]>(m.files, []).map((f) => ({ id: f.id, name: f.name, size: f.size })) } : {}),
    createdAt: m.created_at,
  }
}

/** The messages of one conversation, a page at a time, in order (hidden ones and system ones are not hers). */
function* messagePages(db: Db, conversationId: string): Generator<ReturnType<typeof messageView>[]> {
  for (let after = 0; ; ) {
    const rows = db.all<Record<string, any>>(
      "SELECT m.seq, m.role, m.content, m.source, m.tool_name, m.images, m.files, m.created_at FROM messages m WHERE m.conversation_id = ? AND m.seq > ? AND m.hidden = 0 AND m.role IN ('user', 'assistant', 'tool') ORDER BY m.seq LIMIT ?",
      conversationId,
      after,
      MESSAGE_PAGE,
    )
    if (!rows.length) return
    yield rows.map(messageView)
    after = rows[rows.length - 1]!.seq
  }
}

/** An incognito chat is not kept, so it is not exported either (it is deleted when it ends: endIncognito). */
const exportedConversations = (db: Db) => db.all('SELECT id, agent_id, title, kind, summary, created_at, updated_at FROM conversations WHERE incognito = 0 ORDER BY created_at')
const conversationView = (c: Record<string, any>) => ({ id: c.id, agentId: c.agent_id, title: c.title, kind: c.kind, summary: c.summary, createdAt: c.created_at, updatedAt: c.updated_at })

/** Everything in the export except the conversations, which are the part that grows without limit. */
/**
 * Rows of an incognito chat that is still open (what it asked her, announced, planned or summed up): they go with it
 * when it ends (endIncognito), and are no more exported than its messages are.
 */
const OUTSIDE_INCOGNITO = '(conversation_id IS NULL OR conversation_id NOT IN (SELECT id FROM conversations WHERE incognito = 1))'

export function exportHead(db: Db) {
  const profile = db.get('SELECT content, version, updated_at FROM profile WHERE id = 1')
  return {
    app: 'Faro',
    format: 1,
    exportedAt: now(),
    profile: profile ? { content: profile.content, version: profile.version, updatedAt: profile.updated_at } : null,
    dossier: {
      nodes: db.all('SELECT id, domain, layer, title, summary, confidence, confirmations, origin, valid_from, valid_to, invalidated_at, created_at, updated_at FROM user_dossier_nodes ORDER BY layer, updated_at DESC'),
      edges: db.all('SELECT id, from_node_id, to_node_id, relation, weight, valid_from, invalidated_at, created_at FROM user_dossier_edges ORDER BY created_at'),
      researchRuns: db.all('SELECT id, started_at, finished_at, status, ops_count, summary, cost_usd FROM user_research_runs ORDER BY started_at DESC'),
    },
    memoryCategories: db.all('SELECT memory_id AS memoryId, category, updated_at AS updatedAt FROM memory_categories ORDER BY memory_id'),
    collaborations: db.all('SELECT id, requester_id, recipient_id, conversation_id, approval_id, task_id, state, payload, created_at, updated_at FROM collaboration_requests ORDER BY created_at').map(row => ({ ...row, payload: parseJson(row.payload, {}) })),
    collaborationGrants: db.all('SELECT id, request_id, requester_id, recipient_id, approval_id, payload, revoked_at, created_at FROM collaboration_grants ORDER BY created_at').map(row => ({ ...row, payload: parseJson(row.payload, {}) })),
    agents: db.all('SELECT id, name, tagline, persona, notes, provider, model, created_at FROM agents WHERE archived = 0 ORDER BY sort, created_at').map((a) => ({
      id: a.id,
      name: a.name,
      tagline: a.tagline,
      persona: a.persona,
      notes: a.notes,
      provider: a.provider,
      model: a.model,
      createdAt: a.created_at,
    })),
    memories: db.all('SELECT id, agent_id, kind, content, importance, pinned, source, archived, created_at, updated_at FROM memories ORDER BY created_at').map((m) => ({
      id: m.id,
      agentId: m.agent_id,
      kind: m.kind,
      content: m.content,
      importance: m.importance,
      pinned: !!m.pinned,
      archived: !!m.archived,
      source: m.source,
      createdAt: m.created_at,
      updatedAt: m.updated_at,
    })),
    // People and places Faro keeps cards on, what each conversation was about, and the morning briefs.
    people: db.all('SELECT id, kind, name, aliases, relation, card, created_at, updated_at FROM entities ORDER BY name').map((e) => ({
      id: e.id,
      kind: e.kind,
      name: e.name,
      aliases: parseJson<string[]>(e.aliases, []),
      relation: e.relation,
      card: e.card,
      createdAt: e.created_at,
      updatedAt: e.updated_at,
    })),
    episodes: db.all(`SELECT conversation_id, title, summary, open_loops, started_at, ended_at FROM episodes WHERE ${OUTSIDE_INCOGNITO} ORDER BY started_at`).map((e) => ({
      conversationId: e.conversation_id,
      title: e.title,
      summary: e.summary,
      openLoops: parseJson<string[]>(e.open_loops, []),
      startedAt: e.started_at,
      endedAt: e.ended_at,
    })),
    briefs: db.all('SELECT date, headline, data, created_at FROM briefs ORDER BY created_at').map((b) => ({ date: b.date, headline: b.headline, ...parseJson<Record<string, unknown>>(b.data, {}), createdAt: b.created_at })),
    rules: db.all('SELECT id, agent_id, category, tool, conditions, effect, note, uses, expires_at, created_at FROM rules ORDER BY created_at').map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      category: r.category,
      tool: r.tool,
      conditions: parseJson(r.conditions, {}),
      effect: r.effect,
      note: r.note,
      uses: r.uses,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    })),
    // Between agents: grants, delegated tasks with their messages and artifacts, boards, and the broker's audit.
    agentGrants: db.all('SELECT id, owner_agent_id, peer_agent_id, scope, mode, tags, include_unlabelled, expires_at, created_by, created_at FROM agent_grants ORDER BY created_at').map((g) => ({
      id: g.id,
      ownerAgentId: g.owner_agent_id,
      peerAgentId: g.peer_agent_id,
      scope: g.scope,
      mode: g.mode,
      tags: parseJson<string[]>(g.tags, []),
      includeUnlabelled: !!g.include_unlabelled,
      expiresAt: g.expires_at,
      createdBy: g.created_by,
      createdAt: g.created_at,
    })),
    // Work from an incognito chat is not kept either (it goes when that chat ends).
    agentTasks: db.all('SELECT id, parent_id, root_id, requester_agent_id, worker_agent_id, title, instructions, state, outcome, result, error, usage, created_at, finished_at FROM agent_tasks WHERE incognito = 0 ORDER BY created_at').map((t) => ({
      id: t.id,
      parentId: t.parent_id,
      rootId: t.root_id,
      requesterAgentId: t.requester_agent_id,
      workerAgentId: t.worker_agent_id,
      title: t.title,
      instructions: t.instructions,
      state: t.state,
      outcome: t.outcome,
      result: t.result,
      error: t.error,
      usage: parseJson(t.usage, {}),
      createdAt: t.created_at,
      finishedAt: t.finished_at,
      messages: db.all('SELECT from_agent_id, to_agent_id, type, body, created_at FROM agent_messages WHERE task_id = ? ORDER BY seq', t.id).map((m) => ({ from: m.from_agent_id, to: m.to_agent_id, type: m.type, body: m.body, createdAt: m.created_at })),
    })),
    agentMessages: db.all('SELECT from_agent_id, to_agent_id, type, body, created_at FROM agent_messages WHERE task_id IS NULL AND incognito = 0 ORDER BY seq').map((m) => ({ from: m.from_agent_id, to: m.to_agent_id, type: m.type, body: m.body, createdAt: m.created_at })),
    agentArtifacts: db.all('SELECT id, task_id, agent_id, name, mime, content, created_at FROM agent_artifacts WHERE task_id IS NULL OR task_id NOT IN (SELECT id FROM agent_tasks WHERE incognito = 1) ORDER BY created_at').map((a) => ({ id: a.id, taskId: a.task_id, agentId: a.agent_id, name: a.name, mime: a.mime, content: a.content, createdAt: a.created_at })),
    boards: db.all('SELECT id, title, goal, owner_agent_id, created_at, closed_at FROM boards ORDER BY created_at').map((b) => ({
      id: b.id,
      title: b.title,
      goal: b.goal,
      ownerAgentId: b.owner_agent_id,
      createdAt: b.created_at,
      closedAt: b.closed_at,
      members: db.all('SELECT agent_id, role FROM board_members WHERE board_id = ? ORDER BY agent_id', b.id).map((m) => ({ agentId: m.agent_id, role: m.role })),
      posts: db.all('SELECT agent_id, kind, body, claim_key, created_at FROM board_posts WHERE board_id = ? AND incognito = 0 ORDER BY seq', b.id).map((p) => ({ agentId: p.agent_id, kind: p.kind, body: p.body, claimKey: p.claim_key, createdAt: p.created_at })),
    })),
    agentAudit: db.all('SELECT seq, event, from_agent_id, to_agent_id, task_id, allowed, reason, revealed, withheld, sha256, preview, created_at FROM agent_audit ORDER BY seq').map((e) => ({
      seq: e.seq,
      event: e.event,
      from: e.from_agent_id,
      to: e.to_agent_id,
      taskId: e.task_id,
      allowed: !!e.allowed,
      reason: e.reason,
      revealed: e.revealed,
      withheld: e.withheld,
      sha256: e.sha256,
      preview: e.preview,
      createdAt: e.created_at,
    })),
    tasks: db.all('SELECT id, agent_id, title, instructions, schedule, enabled, next_run_at, last_run_at, last_result, created_by, reminder, created_at FROM tasks ORDER BY created_at').map((t) => ({
      id: t.id,
      agentId: t.agent_id,
      title: t.title,
      instructions: t.instructions,
      schedule: parseJson(t.schedule, {}),
      enabled: !!t.enabled,
      nextRunAt: t.next_run_at,
      lastRunAt: t.last_run_at,
      lastResult: t.last_result,
      createdBy: t.created_by,
      reminder: !!t.reminder,
      createdAt: t.created_at,
    })),
    // Each agent's skills (docs/hermes/04-diseno.md §9.7): the SKILL.md as written (agentskills.io), files, versions.
    skills: exportSkills(db),
    calendar: db.all<{ payload: string }>('SELECT payload FROM faro_calendar_records ORDER BY revision').map((r) => parseJson(r.payload, null)).filter((r: any) => r && !r.deleted),
    // What she told Faro to do from now on (her words and the sentence they came from), and what her settings were before each change.
    standingInstructions: db.all('SELECT id, kind, scope, text, quote, conversation_id, created_at, removed_at FROM standing_instructions ORDER BY created_at').map((r) => ({ id: r.id, kind: r.kind, scope: r.scope, text: r.text, quote: r.quote, conversationId: r.conversation_id, createdAt: r.created_at, removedAt: r.removed_at })),
    settingsHistory: db.all('SELECT id, name, old_value, new_value, origin, at FROM settings_history ORDER BY id').map((r) => ({ id: r.id, name: r.name, oldValue: r.old_value, newValue: r.new_value, origin: r.origin, at: r.at })),
    user: { name: db.setting<string | null>('user.name', null), city: db.setting<string | null>('user.city', null) },
    // Her rhythm: when she is quiet, when she woke (the settings «rhythm.*», and the presence Faro learned it from).
    rhythm: Object.fromEntries(db.all<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'rhythm.%' ORDER BY key").map((r) => [r.key.slice('rhythm.'.length), parseJson(r.value, null)])),
    presence: db.all('SELECT at, device, reason FROM presence ORDER BY seq'),
    // What was done and asked: the Bitácora, what she approved, what was announced, what Faro asked her and what she answered, what it planned to check, routines it proposed, when it worked in the background.
    activity: db.all('SELECT id, agent_id, kind, title, detail, created_at FROM activity ORDER BY seq').map((a) => ({ id: a.id, agentId: a.agent_id, kind: a.kind, title: a.title, detail: parseJson(a.detail, {}), createdAt: a.created_at })),
    // What she saw on the card; the arguments the card summarizes are not repeated.
    approvals: db.all(`SELECT id, agent_id, conversation_id, tool, category, tier, title, details, status, decided_by, decided_at, expires_at, created_at FROM approvals WHERE ${OUTSIDE_INCOGNITO} ORDER BY created_at`).map((a) => ({ id: a.id, agentId: a.agent_id, conversationId: a.conversation_id, tool: a.tool, category: a.category, tier: a.tier, title: a.title, details: parseJson(a.details, {}), status: a.status, decidedBy: a.decided_by, decidedAt: a.decided_at, expiresAt: a.expires_at, createdAt: a.created_at })),
    notifications: db.all(`SELECT id, agent_id, title, body, urgency, conversation_id, read, created_at FROM notifications WHERE ${OUTSIDE_INCOGNITO} ORDER BY created_at`).map((n) => ({ id: n.id, agentId: n.agent_id, title: n.title, body: n.body, urgency: n.urgency, conversationId: n.conversation_id, read: !!n.read, createdAt: n.created_at })),
    asks: db.all(`SELECT id, agent_id, conversation_id, question, why, options, reason, status, answer, later_at, expires_at, created_at, updated_at FROM asks WHERE ${OUTSIDE_INCOGNITO} ORDER BY created_at`).map((a) => ({ id: a.id, agentId: a.agent_id, conversationId: a.conversation_id, question: a.question, why: a.why, options: parseJson(a.options, []), reason: a.reason, status: a.status, answer: a.answer, laterAt: a.later_at, expiresAt: a.expires_at, createdAt: a.created_at, updatedAt: a.updated_at })),
    checks: db.all(`SELECT id, agent_id, conversation_id, due_at, reason, what, status, result, ran_at, created_at FROM checks WHERE ${OUTSIDE_INCOGNITO} ORDER BY created_at`).map((c) => ({ id: c.id, agentId: c.agent_id, conversationId: c.conversation_id, dueAt: c.due_at, reason: c.reason, what: c.what, status: c.status, result: c.result, ranAt: c.ran_at, createdAt: c.created_at })),
    automationProposals: db.all('SELECT id, title, agent_id, ask_id, status, created_at, answered_at FROM automation_proposals ORDER BY created_at').map((p) => ({ id: p.id, title: p.title, agentId: p.agent_id, askId: p.ask_id, status: p.status, createdAt: p.created_at, answeredAt: p.answered_at })),
    // The agents Faro proposed her: what it noticed, the agent it showed, how she answered. Its hashes are not words.
    agentSuggestions: db.all('SELECT id, theme, category, spec, ask_id, agent_id, status, reason, created_at, answered_at FROM agent_suggestions ORDER BY created_at').map((g) => ({ id: g.id, theme: g.theme, category: g.category, agent: parseJson(g.spec, null), askId: g.ask_id, agentId: g.agent_id, status: g.status, reason: g.reason, createdAt: g.created_at, answeredAt: g.answered_at })),
    backgroundRuns: db.all('SELECT id, kind, agent_id, started_at, ended_at, status, steps, input_tokens, output_tokens, cost_usd, notified, asked, planned, refused FROM background_runs ORDER BY started_at').map((r) => ({ id: r.id, kind: r.kind, agentId: r.agent_id, startedAt: r.started_at, endedAt: r.ended_at, status: r.status, steps: r.steps, inputTokens: r.input_tokens, outputTokens: r.output_tokens, costUsd: r.cost_usd, notified: r.notified, asked: r.asked, planned: r.planned, refused: r.refused })),
    // Payments: every line of the ledger (what, where, how much, whether it was authorized).
    ledger: db.all('SELECT id, agent_id, approval_id, rule_id, merchant, domain, amount_cents, currency, description, status, vault_item, expires_at, created_at FROM ledger ORDER BY created_at').map((l) => ({ id: l.id, agentId: l.agent_id, approvalId: l.approval_id, ruleId: l.rule_id, merchant: l.merchant, domain: l.domain, amountCents: l.amount_cents, currency: l.currency, description: l.description, status: l.status, vaultItem: l.vault_item, expiresAt: l.expires_at, createdAt: l.created_at })),
    // The Cofre's labels, sites, user names and last four digits, and who used what: never a password or a card number
    // (those are in the Keychain and are not read here).
    vault: {
      items: db.all('SELECT id, kind, label, domains, username, brand, last4, created_at, updated_at FROM vault_items ORDER BY created_at').map((i) => ({ id: i.id, kind: i.kind, label: i.label, domains: parseJson<string[]>(i.domains, []), username: i.username, brand: i.brand, last4: i.last4, createdAt: i.created_at, updatedAt: i.updated_at })),
      use: db.all('SELECT id, item_id, agent_id, reason, result, created_at FROM vault_use ORDER BY created_at').map((u) => ({ id: u.id, itemId: u.item_id, agentId: u.agent_id, reason: u.reason, result: u.result, createdAt: u.created_at })),
    },
    // The bank review's own record (counts and states; the movements are in `banking`, which the route adds).
    bankingReviews: db.all(`SELECT id, agent_id, conversation_id, state, total, pending, classified, ask_id, reason, created_at, updated_at, reviewed_at FROM banking_reviews WHERE ${OUTSIDE_INCOGNITO} ORDER BY created_at`).map((r) => ({ id: r.id, agentId: r.agent_id, conversationId: r.conversation_id, state: r.state, total: r.total, pending: r.pending, classified: r.classified, askId: r.ask_id, reason: r.reason, createdAt: r.created_at, updatedAt: r.updated_at, reviewedAt: r.reviewed_at })),
    // Proactivity: the rules she keeps and every judgment about a follow-up (they quote her words).
    proactivity: {
      rules: parseJson(db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'proactivity.rules'")?.value, null),
      decisions: db.all(`SELECT agent_id, conversation_id, task_id, outcome, reason, mode, rules, title, question, evidence, due_at, created_at FROM proactive_decisions WHERE ${OUTSIDE_INCOGNITO} ORDER BY seq`).map((d) => ({
        agentId: d.agent_id,
        conversationId: d.conversation_id,
        taskId: d.task_id,
        outcome: d.outcome,
        reason: d.reason,
        mode: d.mode,
        rules: parseJson(d.rules, []),
        title: d.title,
        question: d.question,
        evidence: d.evidence,
        dueAt: d.due_at,
        createdAt: d.created_at,
      })),
    },
  }
}

/**
 * Everything Faro keeps about her, in memory: the head and the conversations with their messages. Meant for tests
 * and small data: the route streams the same content (exportChunks) so a large history never sits in one string.
 */
export function exportData(db: Db) {
  return {
    ...exportHead(db),
    conversations: exportedConversations(db).map((c) => ({ ...conversationView(c), messages: [...messagePages(db, c.id)].flat() })),
  }
}

/**
 * The export as JSON text in pieces, the same content as exportData with `banking` (her bank snapshot, which only the
 * banking service can open) added: the head, then each conversation with its messages a page at a time. Between
 * pages it lets the server do other work, so an export of a very large history neither freezes Faro nor holds the
 * whole history in memory, and it is not bound by the longest string V8 can build.
 */
export async function* exportChunks(app: App): AsyncGenerator<string> {
  const head = JSON.stringify({ ...exportHead(app.db), banking: await app.banking.exportData() })
  yield `${head.slice(0, -1)},"conversations":[`
  let first = true
  for (const c of exportedConversations(app.db)) {
    yield `${first ? '' : ','}${JSON.stringify({ ...conversationView(c), messages: [] }).slice(0, -2)}`
    first = false
    let firstMessage = true
    for (const page of messagePages(app.db, c.id)) {
      yield `${firstMessage ? '' : ','}${page.map((m) => JSON.stringify(m)).join(',')}`
      firstMessage = false
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    yield ']}'
  }
  yield ']}'
}

export interface EraseResult {
  memories: number
  conversations: number
  tasks: number
  rules: number
}

/**
 * Every table «Borrar todo» empties, in one list (docs/jueces/20): add a table that keeps what she said, what Faro
 * learned or what it did here, and erase covers it. Children before parents (foreign keys).
 */
export const ERASED_TABLES = [
  'faro_calendar_records', 'faro_calendar_mutations', 'faro_calendar_meta', 'calendar_event_receipts',
  // Her standing instructions: her words.
  'standing_instructions',
  // What her settings were before each change (her name, her city, how she set Faro up).
  'settings_history',
  // Between agents: what they passed each other, their boards, the grants and the audit (which quotes memories).
  'collaboration_grants', 'collaboration_requests', 'agent_messages', 'agent_artifacts', 'agent_tasks', 'agent_threads', 'board_posts', 'board_members', 'boards', 'agent_audit', 'agent_grants',
  // Conversations and what waited in their queues; memory (people cards, episodes, dossier, forgotten-fact hashes, profile) and
  // each agent's skills (their files, their ledger, the hashes of what she deleted).
  'banking_review_research', 'banking_reviews', 'run_queue', 'proactive_decisions', 'vault_create_requests', 'branch_bridges', 'branch_meta', 'messages', 'episodes', 'conversations', 'user_dossier_edges', 'user_dossier_nodes', 'user_research_runs', 'memory_categories', 'memory_scope_changes', 'memory_evidence', 'memories', 'entities', 'memory_tombstones', 'profile',
  'skill_files', 'skill_events', 'skill_tombstones', 'skills',
  // What was done and asked: briefs, routines, rules, approvals, notices, the Bitácora, payments, one-time nonces.
  'briefs', 'tasks', 'rules', 'approvals', 'notice_deliveries', 'notifications', 'activity', 'ledger', 'nonces', 'payment_trust_turns', 'payment_attempts',
  // Proactivity: her presence (her rhythm is learned from it), questions, the checks agents planned, routine proposals,
  // and the record of background passes (when Faro looked, what it cost).
  'presence', 'banking_review_answer_receipts', 'ask_followups', 'ask_reply_policy', 'vault_edit_proposals', 'ask_human_answers', 'asks', 'checks', 'automation_proposals', 'agent_suggestions', 'background_runs',
  // Who used which credential and when (the Cofre itself stays): the trace quotes nothing, so it goes with the rest.
  'vault_use',
] as const

/**
 * Every other table, and why «Borrar todo» keeps it: set-up, not memory (a test checks that every table in faro.db is
 * in one of the two lists, so a new one cannot be forgotten).
 */
export const KEPT_TABLES: Record<string, string> = {
  meta: 'the install id',
  settings: 'her settings (the ones that say something about her go: ERASED_SETTINGS)',
  providers: 'which model providers are connected (keys live in the Keychain)',
  agents: 'the team itself (notebooks and sensitive topics are emptied)',
  vault_items: 'the Cofre: accounts and cards she saved',
  vault_login_methods: 'how each saved Cofre account signs in; email-code accounts have no password',
  vault_grants: 'which agent may use each item of the Cofre',
  devices: 'paired iPhones',
  push_devices: 'how each paired iPhone gets notices with Faro closed (its background token hash, its APNs token)',
  pairings: 'pairing codes',
  mcp_servers: 'connectors she added',
  model_spend: 'what models cost (her spending caps count it)',
  memory_spend: 'what background memory work cost today (its daily cap)',
  schema_version: 'the database version',
}

/**
 * Settings that say something about her: her name and city, the first run, the brief, the titles of profile
 * sections she wrote («Mi divorcio»), proactivity rules she wrote, the sites she opened with agents (browser.herHosts, browser.handoffSites, browser.handoffNewSites), the time zone her Mac was last in (system.zone), her rhythm (rhythm.*), the vigía's notes and
 * when Faro last tidied her memory, and what Finanzas and the bank review kept about her money (the sealed bank
 * snapshot with the categories she taught it, its audit, which movements a question was about). The defaults come back.
 */
export const ERASED_SETTINGS = [
  'user.name', 'user.city', 'onboarding', 'morningBrief.taskId', 'memory.profileLocked', 'proactivity.rules', 'proposals.lastDay',
  'vigia.lastRunAt', 'vigia.lastAttemptAt', 'vigia.retryAt', 'vigia.conversations', 'digest.lastAt', 'memory.consolidatedAt', 'backup.recovered',
  'agentSuggest.lastLookAt', 'agentSuggest.lastTryAt', 'automations.routineAskedFor',
  'skills.curator.lastRunAt', 'skills.curator.lastRun', 'skills.curator.consolidated', 'skills.curator.pending', 'skills.diagnostics',
  'browser.herHosts', 'browser.handoffSites', 'browser.handoffNewSites', 'system.zone',
  // The per-chat browser synchronization debt is replaced by whole-profile wipes in eraseAll.
  'browser.privatePending', 'browser.privatePendingNotified',
  // Money: the encrypted snapshot (accounts, movements, balance history, her categories) and who read what from it;
  // the review's pointers into her movements (banking.review.capabilities-migrated is a one-time flag, not hers).
  'banking.sealed', 'banking.audit', 'banking.review.config', 'banking.review.current', 'banking.review.conversation', 'banking.review.traversal',
  'banking.review.consultations', 'banking.review.consultationResults', 'banking.review.autoConsultAttempt', 'banking.review.worn', 'banking.review.wornAnswer',
  'banking.review.candidateCooldowns', 'banking.review.tray',
  // Which of her chats, memories and notes the bank marks were put back on, by id (services/bank-context.ts).
  'banking.provenance.record',
  'finance.seen',
  'dossier.lastResearchAt',
  'tree.activeBranch',
]

/** Families of settings erased by their beginning: one key per rhythm signal, receipt, conversation or ask. */
export const ERASED_SETTING_PREFIXES = [
  'rhythm.', 'vault.chat.receipt:', 'vault.edit.', 'vault.file.receipt:', 'ask.decision.receipt:', 'memory.continuity.', 'skills.retry:', 'skills.cooldown:', 'skills.personRevision:',
  'resume.receipt:', 'browser.verificationClick29:', 'browser.verificationAttempt:', 'payment.trust.plan:',
  // Which message of a chat a turn that saw a key keeps screenshots out from (agents/conversations.ts keepNoCaptures).
  'keys.captureSince:',
  // One per question about her bank movements: it holds the transaction ids and fingerprints.
  'banking.review.questionConsultation.',
]

/**
 * Every other setting a service writes, and why «Borrar todo» keeps it (a test reads the keys the server writes and
 * requires each to be here or erased: a new key that holds her data cannot be forgotten). A key ending in «.» or «:»
 * stands for the whole family.
 */
export const KEPT_SETTINGS: Record<string, string> = {
  'actual.': 'where the Finanzas server is and the migration marks; no budget data (the local copy is emptied)',
  'agents.rootBudgetUsd': 'her spending cap',
  'attention.maxAlertsPerDay': 'her setting',
  'autonomy': 'her setting',
  'backups.refreshOwed': 'a flag for the backup scheduler',
  'backup.checkFirst': 'a flag for the backup scheduler',
  'banking.agent': 'which agent is Finanzas\' (set-up)',
  'banking.config': 'the banks: emptied by Banking.eraseAll (connections and their credentials go; the refresh interval stays)',
  'banking.enabled': 'that native Finanzas is the one chosen (set-up)',
  'banking.exposure': 'the old mark per agent that had read bank data, read once at startup and turned into marks on what holds it (services/bank-context.ts), then removed',
  'banking.grants': 'which agent may read the banks: set-up, like the Cofre\'s',
  'banking.provenance': 'a one-time migration flag: the bank marks were put back by where things were written (services/bank-context.ts)',
  'banking.provenanceReady': 'her go-ahead for that migration, given once its dry run was read on a copy of her data (app.ts)',
  'memory.observationsCanonicalized': 'completed receipt migration; independent of the erased contents',
  'banking.review.capabilities-migrated': 'a one-time migration flag',
  'browser.legacyJarAgent': 'which agent owns the old shared browser profile',
  'browser.pass.enabled:': 'her choice of which browsers use the Pass extension',
  'browser.pendingWipes': 'the browser wipes still owed (eraseAll adds to it)',
  'budget': 'her spending caps', 'budget.notified': 'the budget notices already sent',
  'calendar.': 'calendar set-up and the erase marks (eraseData writes them)',
  'capabilities.disabled': 'her choice of capabilities off',
  'codes.allowed': 'her setting: whether Faro may read the verification codes that reach her (services/codes.ts)',
  'chatgpt.': 'the signed-in ChatGPT account (set-up, like the providers; its tokens are in the Keychain)',
  'computer.live.hold': 'a live-view hold that ends with its chat',
  'context.budgetTokens': 'her setting',
  'digest.catchupAt': 'when the last digest ran',
  'forget.pendingReasoning': 'pointers to messages that are gone after the erase; read once and dropped',
  'finance.actual': 'which Finanzas server and budget she connected (set-up, like a connector; no budget data in it)',
  'google.account': 'the signed-in Google account (set-up; its tokens are in the Keychain)',
  'health.': 'the state of Faro\'s own parts (permissions, helpers), nothing about her',
  'mac.': 'whether she allowed the Mac to be driven',
  'mcp.money.': 'whether a connector operates on money: a gate classification, not bank data; removing its connector deletes it',
  'mcp.signins': 'how many times each connector signed in',
  'memory.dailyBudgetUsd': 'her setting', 'memory.model': 'her setting', 'memory.organization.v1': 'a migration mark',
  'memory.localEmbeddings': 'her setting: search by meaning with the model on her Mac (the model, public data, stays in models/ like dictation\'s)',
  'memory.profileDirty': 'a flag for the profile (the profile is erased)',
  'memory.reflectDelayMs': 'her setting',
  'model.': 'the model\'s idle limit, its relief state and notices', 'morningBrief.mode': 'her setting',
  'notifications.': 'her notice settings and which of her devices are asking for them',
  'openrouter.model': 'her model choice',
  'paused': 'her Pause switch',
  'plugins.': 'which plugins are installed and on (their data/ folders are emptied)',
  'policy.revision': 'a counter',
  'power.': 'her power settings',
  'prices.overrides': 'her own prices',
  'proactivity': 'her proactivity setting', 'proactivity.dailyUsd': 'her spending cap',
  'proton.': 'the state of the Proton set-up forms (no secret in them)',
  'provider.key.request': 'the private form to type a provider key',
  'push.': 'how her paired iPhones get notices',
  'reminders.consent': 'her permission for Reminders',
  'runtimes.': 'the installed helper runtimes',
  'server.callbackPort': 'the local port the standalone base prefers for registered provider redirects',
  'server.baseId': 'the identity of the installed Faro Server, shared by its paired devices',
  'skills.creationNudgeInterval': 'her setting', 'skills.curator.consolidate': 'her setting', 'skills.curator.enabled': 'her setting',
  'skills.curator.unusedArchiveAfterDays': 'her setting', 'skills.dailyBudgetUsd': 'her setting', 'skills.enabled': 'her setting',
  'skills.reviewCooldownMs': 'her setting', 'skills.reviewDelayMs': 'her setting', 'skills.reviewQuiescenceMs': 'her setting', 'skills.upgrade': 'a migration mark',
  'system.lastSleep': 'when the Mac last slept (a time, nothing else)',
  'titles.delayMs': 'her setting',
  'tools.timeoutMs': 'her setting', 'turn.burstMs': 'her setting', 'turn.maxSteps': 'her setting', 'turn.segment': 'her setting',
  'ui.': 'how she sees Faro',
  'upgrade.': 'migration marks',
  'vault.revision': 'a counter for the Cofre',
  'vault.purge': 'ids of Cofre entries she deleted whose secret is still to be deleted (no name, no secret): erasing it would leave the secret behind',
  'vigia.enabled': 'her setting', 'vigia.everyHours': 'her setting',
  'voice': 'her setting', 'voice.speakBack': 'her setting', 'images': 'her setting',
  'web.searchModel': 'her setting', 'web.googleSearchModel': 'her setting', 'web.searxngUrl': 'her setting',
  'computer.': 'live view state',
}

/** The sql that deletes every setting in the erased lists. */
const ERASED_SETTINGS_WHERE = `key IN (${ERASED_SETTINGS.map(() => '?').join(', ')})${ERASED_SETTING_PREFIXES.map(() => ' OR substr(key, 1, length(?)) = ?').join('')}`
const ERASED_SETTINGS_ARGS = [...ERASED_SETTINGS, ...ERASED_SETTING_PREFIXES.flatMap((p) => [p, p])]

/**
 * Deletes what Faro knows and did: every table in ERASED_TABLES, the agents' notebooks and the sensitive topics
 * each may know, and the files that hold the same: images, screenshots and attached documents (media/), the logs
 * (logs/), the icons of visited sites (favicons/), the page previews (previews/), the backups of faro.db (backups/), the
 * copies of what agents uploaded to a page (runtimes/subidas), what plugins saved in their data/ folders and — when
 * given — the agents' work folder (~/Faro/Trabajo). The bank snapshot's setting goes here; the banks' credentials and
 * Finanzas' local copy of the budget go in eraseAll(). Agents, providers, the vault (with which agent may use each item) and paired devices
 * stay: they are set-up, not memory, and the privacy page says so. Each agent's browser is wiped by eraseAll().
 */
export function eraseData(db: Db, dataDir: string, opts: { workDir?: string } = {}): EraseResult {
  const count = (table: string) => Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0)
  const result: EraseResult = { memories: count('memories'), conversations: count('conversations'), tasks: count('tasks'), rules: count('rules') }
  db.tx(() => {
    const calendarStore = db.get<{ value: string }>("SELECT value FROM faro_calendar_meta WHERE key='storeId'")?.value
    if (calendarStore) db.setSetting('calendar.erasedStores', [...new Set([...db.setting<string[]>('calendar.erasedStores', []), calendarStore])])
    for (const table of ERASED_TABLES) db.run(`DELETE FROM ${table}`)
    db.setSetting('calendar.erased', true)
    db.setSetting('calendar.apple.enabled', false)
    // Notebooks, and which sensitive topics (health, money…) each agent may know: both say something about her.
    db.run("UPDATE agents SET notes = '', notes_bank = '{}', sensitive_ok = '[]'")
    db.run(`DELETE FROM settings WHERE ${ERASED_SETTINGS_WHERE}`, ...ERASED_SETTINGS_ARGS)
  })
  // What incognito work learned of her sites and any in-memory 2FA waits/digests.
  forgetIncognitoSites()
  clearCodeMemory()
  // The search indexes keep their own copy of every word until rebuilt, and the WAL keeps recent pages: rebuild
  // all FTS indexes from the (now empty) tables, then fold the WAL in and compact the file.
  for (const fts of ['memories_fts', 'episodes_fts', 'user_dossier_fts']) db.run(`INSERT INTO ${fts}(${fts}) VALUES ('rebuild')`)
  try {
    db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);')
  } catch {
    // A statement still open elsewhere: secure_delete already overwrote the deleted rows; the file shrinks later.
  }
  // …and the folder a video's picture was being made in, or a photo of her library exported to, should one be left
  // (tools/visual-media.ts poster, fromPhotos).
  removeFiles(join(dataDir, 'media'), (f) => /^(img|fil)_[a-z0-9]+(\.mime|\.txt)?$|^\.(cartel|fotos)-/.test(f))
  removeFiles(join(dataDir, 'favicons'), () => true)
  // The link cards agents showed: addresses, titles, descriptions and pictures of the pages she looked at.
  removeFiles(join(dataDir, 'previews'), () => true)
  removeFiles(join(dataDir, 'sandbox'), () => true)
  removeFiles(join(dataDir, BACKUP_DIR), () => true)
  // The copies browser_upload made of her files for a page to read.
  dropUploadCopies(dataDir, { all: true })
  // What plugins saved in their own data/ folder (the plugin stays; its data is hers).
  erasePluginData(join(dataDir, 'plugins'))
  // Logs: the open ones are emptied in place (the desktop keeps appending to them), the rotated ones go.
  for (const f of list(join(dataDir, 'logs'))) {
    const path = join(dataDir, 'logs', f)
    try {
      if (/\.log$/.test(f)) truncateSync(path, 0)
      else if (/\.log\.\d+$/.test(f)) rmSync(path, { force: true })
    } catch {}
  }
  // What the agents wrote in their terminal folders (one per agent, ~/Faro/Trabajo/<agent>).
  if (opts.workDir) for (const f of list(opts.workDir)) if (/^[A-Za-z0-9_-]{1,64}$/.test(f)) rmSync(join(opts.workDir, f), { recursive: true, force: true })
  return result
}

/** Empties each installed plugin's data/ folder, never following a link out of the plugins folder. */
function erasePluginData(plugins: string) {
  for (const slug of list(plugins)) {
    const data = join(plugins, slug, 'data')
    try {
      if (lstatSync(join(plugins, slug)).isSymbolicLink() || !lstatSync(data).isDirectory()) continue
    } catch {
      continue // No data/ folder: nothing to delete.
    }
    for (const f of list(data)) rmSync(join(data, f), { recursive: true, force: true })
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return [] // Not there yet: nothing to delete.
  }
}

function removeFiles(dir: string, which: (name: string) => boolean) {
  for (const f of list(dir)) if (which(f)) rmSync(join(dir, f), { recursive: true, force: true })
}

/**
 * «Borrar todo», start to end: nothing running or queued goes on writing, a reflection in flight writes nothing,
 * every table and file in eraseData goes (with the agents' work folder), the bank snapshot goes with the bank
 * connections and their credentials, Finanzas' local copy of the budget is emptied, and each agent's browser profile
 * is wiped (sign-ins, cookies, cache, stored pages: now, or as soon as the Mac app connects). Each agent then says
 * hello again.
 */
export async function eraseAll(app: App, opts: { workDir?: string } = { workDir: workRoot() }): Promise<EraseResult> {
  let erased: EraseResult
  try {
    // Nothing may be writing into what is about to disappear, and nothing queued runs afterwards. Inside the try:
    // whatever fails from here on, the flag is cleared below and work can start again.
    app.runtime.eraseAll()
    for (let i = 0; i < 50 && app.runtime.running().length; i++) await sleep(100)
    await stopShellProcesses(app, { prune: true }).catch(() => undefined)
    app.reflection.erased()
    app.titles?.stop()
    app.skills.erased()
    app.previews.erase()
    // What is still on a lock screen (a preview of an erased chat, a payment card) leaves it: the Mac removes every
    // notification it showed, and the push relay works out what to clear on the iPhone from the delivery records, which
    // eraseData empties: so the event goes first.
    bus.publish({ type: 'notification.read', ids: 'all' })
    // The banks go first: a read of the bank in flight ends before the snapshot is dropped, and none starts after.
    await app.banking.eraseAll()
    await app.finance.eraseLocalCopy()
    erased = eraseData(app.db, app.options.dataDir, opts)
  } finally {
    // Until here nothing starts (a result, a routine, a delegated task): what was cut by this erase reports nothing.
    app.runtime.erased()
  }
  app.backups.eraseAll()
  app.profiles.wipeAll()
  log.info('erased everything at the person\'s request', erased)
  for (const agent of app.agents.list()) app.introduce(agent)
  for (const type of ['memory.updated', 'task.updated', 'rule.updated', 'conversation.updated', 'ledger.updated', 'check.updated', 'ask.updated', 'rhythm.updated', 'banking.updated'] as const) bus.publish({ type })
  // The updates above carry no payload: a screen that holds the erased chats, cards and notes starts again from this.
  bus.publish({ type: 'data.erased' })
  return erased
}

/** An incognito chat that sat unused this long has ended. */
export const INCOGNITO_IDLE_MS = 12 * 3_600_000

/**
 * An incognito chat is not kept: it is deleted when it ends — she starts another conversation with that agent
 * (`agentId`), Faro starts again (`all`), or it sat unused for INCOGNITO_IDLE_MS (`idleMs`) — with its images and
 * screenshots, what it asked her and what it announced, and the work it handed to other agents (forgetWorkFrom).
 * Work it handed on that is still going runs to its end, as incognito, and goes once nothing of it is open.
 * Returns how many ended.
 */
export function endIncognito(app: App, which: { agentId?: string; idleMs?: number; all?: boolean }): number {
  let ended = 0
  // Chats first: the threads their work ran in go with them.
  for (const r of app.db.all<{ id: string; agent_id: string; kind: string; created_at: string; updated_at: string }>("SELECT id, agent_id, kind, created_at, updated_at FROM conversations WHERE incognito = 1 ORDER BY kind = 'delegation'")) {
    // A thread work from an incognito chat ran in ends with that chat; on its own only when Faro starts again, or once
    // it sat unused. Never while work in it is still open; as soon as nothing is, once the chat it came from is gone.
    const work = r.kind === 'delegation'
    if (which.agentId && (work || r.agent_id !== which.agentId)) continue
    if (!app.db.get('SELECT 1 FROM conversations WHERE id = ?', r.id)) continue
    if (work) {
      const orphan = !askedFromLiveChat(app, r.id)
      if (orphan) cancelUnanswerable(app, r.id)
      if (openWorkIn(app, r.id)) continue
      if (which.idleMs !== undefined && (app.runtime.isRunning(r.id) || (!orphan && Date.now() - Date.parse(r.updated_at) < which.idleMs))) continue
    } else if (which.idleMs !== undefined && (Date.now() - Date.parse(r.updated_at) < which.idleMs || app.runtime.isRunning(r.id))) continue
    try {
      forgetWorkFrom(app, r)
      endConversation(app, r.id)
      ended++
    } catch (e: any) {
      log.warn('incognito chat not deleted yet:', e?.message ?? e)
    }
  }
  // No incognito chat left: what its work learned of her sites in memory goes too.
  if (!app.db.get('SELECT 1 FROM conversations WHERE incognito = 1')) {
    forgetIncognitoSites()
    void stopShellProcesses(app, { incognito: true, prune: true }).catch(() => undefined)
  }
  // What its pages left in the agents' browser (cache, cookies and storage of the sites it visited) goes with it.
  if (ended) void app.profiles?.forgetIncognito()
  return ended
}

const OPEN_TASK = "('submitted','working','input-required')"

/**
 * Work in this thread's conversation, or below it in another thread, is still open. A task goes with its parent
 * (agent_tasks.parent_id cascades): a finished one is not removed while something it asked for still runs.
 */
function openWorkIn(app: App, room: string): boolean {
  return !!app.db.get(
    `WITH RECURSIVE tree(id) AS (
       SELECT k.id FROM agent_tasks k JOIN agent_threads t ON t.id = k.thread_id WHERE t.conversation_id = ?
       UNION SELECT c.id FROM agent_tasks c JOIN tree ON c.parent_id = tree.id)
     SELECT 1 FROM agent_tasks WHERE id IN (SELECT id FROM tree) AND state IN ${OPEN_TASK} LIMIT 1`,
    room,
  )
}

/** Some work in this thread's conversation was asked from a chat that is still there. */
function askedFromLiveChat(app: App, room: string): boolean {
  return !!app.db.get(
    `SELECT 1 FROM agent_tasks k JOIN agent_threads t ON t.id = k.thread_id LEFT JOIN agent_tasks root ON root.id = k.root_id
     JOIN conversations o ON o.id = COALESCE(root.origin_conversation_id, k.origin_conversation_id) WHERE t.conversation_id = ? LIMIT 1`,
    room,
  )
}

/**
 * Work waiting for an answer from a chat that ended (and from no task still open above it) can never get one: it is
 * cancelled, so its thread can go. Work that runs on is left to finish.
 */
function cancelUnanswerable(app: App, room: string) {
  const stuck = app.db.all<{ id: string }>(
    `SELECT k.id FROM agent_tasks k JOIN agent_threads t ON t.id = k.thread_id WHERE t.conversation_id = ? AND k.state = 'input-required'
     AND (k.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM agent_tasks p WHERE p.id = k.parent_id AND p.state IN ${OPEN_TASK}))`,
    room,
  )
  for (const t of stuck) app.dispatch.cancel(t.id, say('privacy.incognitoEnded'), 'system')
}

/** Deletes one incognito conversation with what it asked her, announced and left in the Bitácora. */
function endConversation(app: App, conversationId: string) {
  app.approvals.expireForConversation(conversationId, 'deleted')
  app.runtime.stop(conversationId)
  const notices = app.db.all<{ id: string }>('SELECT id FROM notifications WHERE conversation_id = ?', conversationId).map((n) => n.id)
  app.db.tx(() => {
    app.db.run('DELETE FROM approvals WHERE conversation_id = ?', conversationId)
    app.db.run('DELETE FROM notifications WHERE conversation_id = ?', conversationId)
    app.db.run("DELETE FROM activity WHERE json_valid(detail) AND json_extract(detail, '$.conversationId') = ?", conversationId)
  })
  app.conversations.delete(conversationId)
  // Stop and purge any shell processes launched by this incognito conversation.
  void stopShellProcesses(app, { conversationId, prune: true }).catch(() => undefined)
  // The copies of what it uploaded to a page.
  dropUploadCopies(app.options.dataDir, { conversationId })
  if (notices.length) bus.publish({ type: 'notification.read', ids: notices })
}

/**
 * What an incognito conversation handed to other agents, and what they handed on: the tasks born in it that ended
 * (their messages and artifacts go with them), the incognito threads they ran in, and the notes and board posts
 * written from incognito by those agents while it lasted. A task still open runs on in its thread, which goes once
 * nothing in it is open (endIncognito).
 */
function forgetWorkFrom(app: App, c: { id: string; agent_id: string; created_at: string }) {
  const tasks = app.db.all<{ id: string; parent_id: string | null; thread_id: string; worker_agent_id: string; state: string }>(
    'SELECT id, parent_id, thread_id, worker_agent_id, state FROM agent_tasks WHERE incognito = 1 AND (root_id IN (SELECT id FROM agent_tasks WHERE origin_conversation_id = ?) OR thread_id IN (SELECT id FROM agent_threads WHERE conversation_id = ?))',
    c.id,
    c.id,
  )
  // What is open, and what is above it (removing a task removes what it asked for: agent_tasks.parent_id cascades).
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const running = new Set<(typeof tasks)[number]>()
  for (const t of tasks) {
    if (!['submitted', 'working', 'input-required'].includes(t.state)) continue
    for (let up: (typeof tasks)[number] | undefined = t; up && !running.has(up); up = up.parent_id ? byId.get(up.parent_id) : undefined) running.add(up)
  }
  const busy = new Set([...running].map((t) => t.thread_id))
  const working = new Set([...running].map((t) => t.worker_agent_id))
  const ended = tasks.filter((t) => !running.has(t))
  const threads = [...new Set(ended.map((t) => t.thread_id))].filter((t) => !busy.has(t))
  const rooms = threads
    .map((t) => app.db.get<{ id: string }>("SELECT c.id FROM agent_threads t JOIN conversations c ON c.id = t.conversation_id AND c.incognito = 1 AND c.kind = 'delegation' WHERE t.id = ?", t)?.id)
    .filter((id): id is string => !!id && id !== c.id)
  const agents = new Set([c.agent_id, ...ended.map((t) => t.worker_agent_id).filter((a) => !working.has(a))])
  app.db.tx(() => {
    for (const t of ended) app.db.run('DELETE FROM agent_tasks WHERE id = ?', t.id)
    for (const a of agents) {
      app.db.run('DELETE FROM agent_messages WHERE incognito = 1 AND task_id IS NULL AND from_agent_id = ? AND created_at >= ?', a, c.created_at)
      app.db.run('DELETE FROM board_posts WHERE incognito = 1 AND agent_id = ? AND created_at >= ?', a, c.created_at)
    }
  })
  for (const room of rooms) if (app.db.get('SELECT 1 FROM conversations WHERE id = ?', room)) endConversation(app, room)
  for (const t of threads) app.db.run('DELETE FROM agent_threads WHERE id = ? AND (conversation_id IS NULL OR conversation_id = ?) AND NOT EXISTS (SELECT 1 FROM agent_tasks WHERE thread_id = ?)', t, c.id, t)
}

/**
 * What one agent passes another (a task's instructions or result, a message, a question, a board post, a handoff)
 * never carries a secret, nor a sensitive memory recalled in this conversation's window (health, debts…): those
 * reach the main agent in a clean chat and stop there. Returns why it is blocked, or undefined.
 */
export function outboundLeak(app: App, conversationId: string | null, texts: string[], receivers: string[] | null = null): string | undefined {
  const text = texts.filter(Boolean).join('\n')
  if (!text.trim()) return undefined
  const secret = detectSecret(text)
  if (secret) return `lleva ${secret}`
  if (!conversationId) return undefined
  let conversation
  try {
    conversation = app.conversations.get(conversationId)
  } catch {
    return undefined
  }
  const said = terms(text)
  // Something delicate of hers — remembered, or only said in this conversation — unless she asked that the receiver
  // know it (memory/scope.ts delicateLeak, docs/profundidad/03 A3).
  const delicate = delicateLeak(app, conversation, text, receivers)
  if (delicate) return delicate
  // A skill loaded here on a sensitive topic: its sensitive lines stay with this agent (docs/hermes/04-diseno.md §9.8).
  for (const { skill, text: body } of loadedSkills(app, conversationId)) {
    if (!skill.sensitiveCategory) continue
    for (const line of body.split('\n')) {
      const t = terms(line)
      if (t.length >= 2 && sensitiveCategory(line) && containedIn(t, said) >= 0.6) return 'repite una habilidad sobre un tema delicado'
    }
  }
  return undefined
}
