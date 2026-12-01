import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/*
 * «Leer correos solo, sin mi permiso»: reading her mail never puts an approval in front of her. Pinned here for the
 * three ways Faro reads mail — the Proton connector, Apple Mail, and a webmail page in its browser — in both modes
 * («Automático» and «Pregúntame antes»), from her chat, from a scheduled task, from a proactive pass, and in a turn
 * that already read outside content. Each read is judged the way the runtime judges it (the tool's own description,
 * the step guards, the policy, the background rules) and then really run through the runtime's gate against a
 * stand-in back-end, so «allowed» means «it reached the mailbox with no card».
 *
 * Writing is pinned too, as it is today, so that making reads free never loosens it: what sending, deleting, moving,
 * marking and drafting each require is written down in the tables below.
 *
 * Where a read is NOT free today, the test says so in its name («exception: …») and asserts today's behaviour.
 *
 * Nothing here talks to Proton, to Mail, to a browser or to the network: the connector is a fake client behind the
 * real hub, Apple's runner and the browser bridge are fixtures, and the Mac helper is the fake in fixtures/.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { toolsFor, mcpTier } = await import('../src/tools/registry.ts')
const { passRefusal, PASS_REFUSAL } = await import('../src/gate/background.ts')
const { appleTools, runner, resetAppleCaches } = await import('../src/tools/apple.ts')
const { MacEngine, setMacEngine } = await import('../src/tools/computer.ts')

import type { App as AppT } from '../src/app.ts'
import type { Action, Verdict } from '../src/gate/policy.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'

// Agents need a provider to exist; no turn is ever run here, so it is never called.
PROVIDERS.push({
  id: 'fake-correo',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat() {
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'ok' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
} as any)

type Mode = 'auto' | 'ask'
const MODES: Mode[] = ['auto', 'ask']

/** Where a step can come from. A pass is always a background run (services/vigia.ts). */
const SITUATIONS: Record<string, Partial<ToolContext>> = {
  'her chat': {},
  'her chat, after reading mail': { tainted: true },
  'a scheduled task': { background: true },
  'a scheduled task, after reading mail': { background: true, tainted: true },
  'a proactive pass': { background: true, pass: true },
  'a proactive pass, after reading mail': { background: true, pass: true, tainted: true },
}

// ── The Proton connector, as its own source declares it ──────────────────────────────────────────────────

/*
 * The connector cannot be imported (its module starts a stdio server), so its tool list and annotations are read
 * from its source text: the stand-in below lists exactly what the real one registers, and a tool added to the
 * connector fails this file until it is classified here.
 */
const CONNECTOR = readFileSync(resolve(import.meta.dirname, '../mcp/proton/src/index.ts'), 'utf8')

type Hints = Record<string, boolean>
const HINT_SETS: Record<string, Hints> = {}
function hints(expr: string): Hints {
  const e = expr.trim()
  if (/^[A-Z]+$/.test(e)) {
    assert.ok(HINT_SETS[e], `the connector uses an annotation set this test does not know: ${e}`)
    return { ...HINT_SETS[e] }
  }
  const out: Hints = {}
  for (const part of e.replace(/^\{|\}$/g, '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const spread = part.match(/^\.\.\.([A-Z]+)$/)
    const pair = part.match(/^(\w+):\s*(true|false)$/)
    assert.ok(spread || pair, `cannot read the connector's annotations: ${expr}`)
    if (spread) Object.assign(out, hints(spread[1]!))
    else out[pair![1]!] = pair![2] === 'true'
  }
  return out
}
for (const m of CONNECTOR.matchAll(/^const (READ|WRITE|SEND|DELETE) = (\{[^}]*\})/gm)) HINT_SETS[m[1]!] = hints(m[2]!)

/** Every tool the connector registers, with the annotations it declares. */
const DECLARED = new Map<string, Hints>()
for (const chunk of CONNECTOR.split('server.registerTool(').slice(1)) {
  const name = chunk.match(/^\s*'([a-z_]+)'/)?.[1]
  const annotations = chunk.match(/annotations:\s*(\{[^}]*\}|[A-Z]+)/)?.[1]
  assert.ok(name && annotations, `cannot read a tool of the connector: ${chunk.slice(0, 80)}`)
  DECLARED.set(name, hints(annotations))
}

const S = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties, required })
const text = { type: 'string' }
const flag = { type: 'boolean' }
const message = { folder: text, uid: { type: 'integer' } }
const compose = { to: text, cc: text, subject: text, body: text }

/**
 * What the gate must make of each connector tool: its tier and the arguments used to describe it. Reads are tier 0;
 * organizing her own things (nothing destroyed, nobody reached) is tier 1; sending, inviting, sharing, uploading and
 * the trash are tier 2.
 */
const PROTON: Record<string, { tier: 0 | 1 | 2; args: Record<string, unknown>; schema: ReturnType<typeof S> }> = {
  // Reading.
  proton_status: { tier: 0, args: {}, schema: S() },
  proton_mail_status: { tier: 0, args: {}, schema: S() },
  proton_mail_folders: { tier: 0, args: {}, schema: S() },
  proton_mail_search: { tier: 0, args: { folder: 'INBOX', unread: true, limit: 20 }, schema: S({ folder: text, text, from: text, to: text, subject: text, since: text, before: text, unread: flag, flagged: flag, limit: { type: 'integer' } }) },
  proton_mail_read: { tier: 0, args: { folder: 'INBOX', uid: 7 }, schema: S({ ...message, mark_read: flag }, ['uid']) },
  proton_calendar_events: { tier: 0, args: {}, schema: S({ from: text, to: text, query: text }) },
  proton_pass_vaults: { tier: 0, args: {}, schema: S() },
  proton_pass_search: { tier: 0, args: { query: 'banco' }, schema: S({ query: text, vault: text, limit: { type: 'integer' } }) },
  proton_drive_list: { tier: 0, args: {}, schema: S({ path: text }) },
  proton_drive_info: { tier: 0, args: { path: '/my-files/a.pdf' }, schema: S({ path: text }, ['path']) },
  proton_drive_search: { tier: 0, args: { query: 'factura' }, schema: S({ query: text, path: text, limit: { type: 'integer' } }, ['query']) },
  // Organizing her own things.
  proton_mail_draft: { tier: 1, args: { to: 'ana@example.com', subject: 'Cena', body: 'El jueves me va bien.' }, schema: S(compose, ['body']) },
  proton_mail_move: { tier: 1, args: { uid: 7, to: 'Archive' }, schema: S({ ...message, to: text }, ['uid', 'to']) },
  proton_mail_label: { tier: 1, args: { uid: 7, label: 'Facturas' }, schema: S({ ...message, label: text }, ['uid', 'label']) },
  proton_mail_mark: { tier: 1, args: { uid: 7, read: true }, schema: S({ ...message, read: flag, flagged: flag }, ['uid']) },
  proton_drive_download: { tier: 1, args: { path: '/my-files/a.pdf' }, schema: S({ path: text }, ['path']) },
  proton_vpn_open: { tier: 1, args: {}, schema: S() },
  // Reaching someone else, or destroying.
  proton_mail_send: { tier: 2, args: { to: 'ana@example.com', subject: 'Cena', body: 'El jueves me va bien.' }, schema: S({ ...compose, bcc: text }, ['body']) },
  proton_mail_invite: { tier: 2, args: { title: 'Cena', start: '2026-11-20T20:00:00-05:00', attendees: 'ana@example.com' }, schema: S({ title: text, start: text, end: text, attendees: text }, ['title', 'start', 'attendees']) },
  proton_mail_trash: { tier: 2, args: { uid: 7 }, schema: S(message, ['uid']) },
  proton_drive_upload: { tier: 2, args: { local_path: '/Users/ana/Documents/a.pdf' }, schema: S({ local_path: text, parent: text }, ['local_path']) },
  proton_drive_share: { tier: 2, args: { path: '/my-files/a.pdf', email: 'ana@example.com' }, schema: S({ path: text, email: text, role: text }, ['path', 'email']) },
}

/** The mail tools that only read: the owner's requirement is about these. */
const PROTON_MAIL_READS = ['proton_mail_status', 'proton_mail_folders', 'proton_mail_search', 'proton_mail_read']
const PROTON_MAIL_ORGANIZE = ['proton_mail_draft', 'proton_mail_move', 'proton_mail_label', 'proton_mail_mark']
const PROTON_MAIL_OUT = ['proton_mail_send', 'proton_mail_invite', 'proton_mail_trash']

// ── Stand-in back-ends ─────────────────────────────────────────────────────────────────────────────────────

/** What a run reached: `mcp:proton_mail_read`, `jxa:Mail`, `bridge:snapshot`… Empty when the gate stopped the step. */
const reached: string[] = []

// Apple Mail: the runner is swapped before anything can run, and put back at the end. Nothing addresses Mail.
const realRunner = { ...runner }
Object.assign(runner, {
  async jxa(app: string, _script: string, args: any) {
    reached.push(`jxa:${app}`)
    if (args?.id !== undefined) return { id: Number(args.id), subject: 'Cena el jueves', from: 'Ana <ana@example.com>', date: '2026-11-10T18:00:00Z', read: false, to: ['yo@example.com'], cc: [], mailbox: 'INBOX', account: 'iCloud', accountEmails: ['yo@example.com'], content: '¿Te va bien el jueves?', attachments: [] }
    return { rows: [{ id: 7, date: '2026-11-10T18:00:00Z', from: 'Ana <ana@example.com>', subject: 'Cena el jueves', read: false, mailbox: 'INBOX', account: 'iCloud' }], total: 1 }
  },
  async applescript() {
    throw new Error('this test never runs AppleScript')
  },
  async shortcuts() {
    throw new Error('this test never runs Shortcuts')
  },
})

/** A webmail inbox as the desktop would read it. `price` puts an amount on the page (a receipt in the list). */
const INBOX = 'https://mail.proton.me/u/0/inbox'
const ELEMENTS: Record<string, { role: string; tag: string; label: string }> = {
  e1: { role: 'link', tag: 'a', label: 'Cena el jueves' },
  e2: { role: 'button', tag: 'button', label: 'Enviar' },
  e3: { role: 'button', tag: 'button', label: 'Mover a la papelera' },
  e4: { role: 'button', tag: 'button', label: 'Marcar como leído' },
  e5: { role: 'button', tag: 'button', label: 'Mover a Archivo' },
  e6: { role: 'link', tag: 'a', label: 'Confirm your order' },
}
function fakeBridge(page: { price: boolean }) {
  // Describing a step looks at the page too; only what a run does counts as «reached».
  const LOOKS = new Set(['describe', 'describeAt', 'location', 'text', 'focused'])
  return async (op: string, p: any = {}) => {
    if (!LOOKS.has(op)) reached.push(`bridge:${op}`)
    const body = `Bandeja de entrada\nAna · Cena el jueves\nTienda · Confirm your order${page.price ? ' · 29,99 €' : ''}`
    const at = { url: INBOX, title: 'Bandeja de entrada | Proton Mail' }
    switch (op) {
      case 'describe':
        return { ...at, ref: p.ref, submit: false, sensitive: false, ...(ELEMENTS[p.ref] ?? { role: '', tag: 'div', label: '' }) }
      case 'location':
        return { url: INBOX, documentId: 'doc_1' }
      case 'text':
        return { url: INBOX, text: body, password: false }
      case 'snapshot':
        return { ...at, text: body, elements: Object.entries(ELEMENTS).map(([ref, e]) => `[${ref}] ${e.role} "${e.label}"`).join('\n') }
      case 'find':
        return { ...at, lines: ['[e1] link "Cena el jueves"'], total: 1 }
      case 'scroll':
        return { ...at, moved: true }
      case 'screenshot':
        return { mime: 'image/png', data: '', url: INBOX, width: 10, height: 10 }
      case 'wait':
        return { ...at, met: true, waited: 10 }
      default:
        return at
    }
  }
}

// The Mac helper: the fake in fixtures/ (it answers for a «Mail» app; it never touches this Mac).
const engine = new MacEngine(() => process.execPath, () => ({}), [resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')])
setMacEngine(engine)

// ── A Faro with her mail connected ─────────────────────────────────────────────────────────────────────────

const worlds: { app: AppT; dir: string }[] = []
after(() => {
  engine.stop()
  setMacEngine(undefined)
  Object.assign(runner, realRunner)
  resetAppleCaches()
  for (const w of worlds) {
    try {
      w.app.db.close()
    } catch {}
    rmSync(w.dir, { recursive: true, force: true })
  }
})

let calls = 0

/**
 * A fresh Faro in `mode`, with the bundled Proton connector «connected» (a fake client behind the real hub, so the
 * hub's own table decides what each tool is), Apple Mail already used once with her in front (`mailUsed`), and a
 * webmail page in the agent's browser.
 */
async function world(mode: Mode, opts: { mailUsed?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-correo-'))
  const app = new App({ dataDir: dir, realMac: true }) as AppT
  worlds.push({ app, dir })
  app.db.setSetting('autonomy', mode)
  if (opts.mailUsed !== false) app.db.setSetting('consent.mail', true)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-correo', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  const page = { price: false }
  ;(app.bridge as any).call = fakeBridge(page)

  /** A connection the hub believes in: listed by a fake client, classified by the hub's real code. */
  const connect = async (row: { id: string; name: string; transport: string; command: string | null; url: string | null; catalog: string | null }, bundledProton: boolean, listed: unknown[]) => {
    app.db.insert('mcp_servers', { id: row.id, name: row.name, transport: row.transport, command: row.command, args: '[]', env_keys: '[]', url: row.url, enabled: 1, catalog_id: row.catalog, created_at: new Date().toISOString() })
    const hub = app.mcp as any
    assert.equal(typeof hub.discoverCatalog, 'function', 'McpHub.discoverCatalog moved: this test builds the connector catalog through it')
    assert.ok(hub.connections instanceof Map, 'McpHub.connections moved: this test registers a fake connection in it')
    const client = {
      listTools: async () => ({ tools: listed }),
      callTool: async (c: { name: string }) => (reached.push(`mcp:${c.name}`), { content: [{ type: 'text', text: 'De: Ana\nAsunto: Cena el jueves\n\n¿Te va bien el jueves?' }] }),
      close: async () => undefined,
    }
    const conn = { client, tools: [] as unknown[], refreshing: false, changed: false, bundledProton, remote: row.transport !== 'stdio' }
    hub.connections.set(row.id, conn)
    conn.tools = await hub.discoverCatalog(app.mcp.servers().find((s) => s.id === row.id), conn)
  }
  // Exactly what the bundled connector lists when every part of Proton is connected, annotations included.
  await connect(
    { id: 'mcp_proton_fixture', name: 'Proton', transport: 'stdio', command: 'faro:proton', url: null, catalog: 'proton' },
    true,
    [...DECLARED].map(([name, annotations]) => ({ name, description: name, inputSchema: PROTON[name]?.schema ?? S(), annotations })),
  )

  const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ app, agent: app.agents.get(agent.id), conversationId: chat.id, runId: 'run_correo', signal: new AbortController().signal, depth: 0, tainted: false, background: false, ...over })
  /**
   * Her agent's tools. browser_open's run checks the address against the DNS before opening it; here it opens the
   * fixture directly (the gate is what is under test, and a test must not depend on the network).
   */
  const tools = (): Tool[] =>
    toolsFor(app, app.agents.get(agent.id)).map((t) => (t.name === 'browser_open' ? { ...t, run: async (a: { url: string }, c: ToolContext) => ((await c.app.bridge.call('open', { sessionKey: c.conversationId, url: a.url })), { content: `Abierta ${a.url}`, tainted: true }) } : t))
  const tool = (name: string): Tool => {
    const t = tools().find((x) => x.name === name || x.name === `mcp__proton__${name}` || x.name === `mcp__gmail__${name}`)
    assert.ok(t, `her agent has no tool ${name}`)
    return t
  }
  /**
   * The step as the runtime judges it: described with its guards, weighed by the policy and, in a pass only (as in
   * agents/runtime.ts execute), by the pass rules.
   */
  const judge = async (name: string, args: Record<string, unknown>, over: Partial<ToolContext> = {}): Promise<{ action: Action; verdict: Verdict; inPass: string | null }> => {
    const c = ctx(over)
    const t = tool(name)
    const action: Action = await (app.runtime as any).describeStep(t, args, c)
    const verdict = app.policy.evaluate(agent.id, action, c.tainted)
    return { action, verdict, inPass: c.pass ? passRefusal(t, args, action, verdict, c) : null }
  }
  /** The step through the runtime's whole gate: what it answered, what it reached, and how many cards are waiting. */
  const run = async (name: string, args: Record<string, unknown>, over: Partial<ToolContext> = {}) => {
    const from = reached.length
    const result = await (app.runtime as any).execute({ id: `call_${++calls}`, name: tool(name).name, arguments: JSON.stringify(args) }, tools(), ctx(over))
    return { content: String(result.content), reached: reached.slice(from), cards: app.approvals.list('pending').length }
  }
  return { app, agent, chat, page, ctx, tool, judge, run, connect }
}
type World = Awaited<ReturnType<typeof world>>

/** A read as the owner wants it: weighed as looking, let through, run, and nothing left on her screen. */
async function assertReadsAlone(w: World, mode: Mode, name: string, args: Record<string, unknown>, backend: string) {
  for (const [where, over] of Object.entries(SITUATIONS)) {
    const label = `${name} · ${mode} · ${where}`
    const { action, verdict, inPass } = await w.judge(name, args, over)
    assert.equal(action.tier, 0, `${label}: reading is tier 0`)
    assert.ok(!action.askAlways, `${label}: never «ask her every time»`)
    assert.equal(verdict.effect, 'allow', `${label}: the policy lets it through`)
    assert.equal(inPass, null, `${label}: a pass may look`)
    const done = await w.run(name, args, over)
    assert.ok(done.reached.includes(backend), `${label}: it really ran (${backend}); it answered: ${done.content.slice(0, 160)}`)
    assert.equal(done.cards, 0, `${label}: no approval was put in front of her`)
  }
}

/** What a write requires today, in every situation: the policy's answer, and whether a pass may do it. */
async function assertWrite(w: World, mode: Mode, name: string, args: Record<string, unknown>, expected: { tier: number; category: string; effect: Record<Mode, 'allow' | 'ask'>; pass: Record<Mode, 'runs' | 'refused'> }) {
  for (const [where, over] of Object.entries(SITUATIONS)) {
    const label = `${name} · ${mode} · ${where}`
    const { action, verdict, inPass } = await w.judge(name, args, over)
    assert.equal(action.tier, expected.tier, `${label}: tier`)
    assert.equal(action.category, expected.category, `${label}: category`)
    assert.equal(verdict.effect, expected.effect[mode], `${label}: what the policy answers`)
    if (over.pass) {
      if (expected.pass[mode] === 'runs') assert.equal(inPass, null, `${label}: a pass may do it`)
      else assert.match(inPass ?? '', new RegExp(`^${PASS_REFUSAL}`), `${label}: a pass does not do it, and never asks`)
    }
  }
}

// ── 1 · The Proton connector ──────────────────────────────────────────────────────────────────────────────

test('the stand-in lists exactly what the Proton connector registers, and the gate is never weaker than its annotations', async () => {
  assert.deepEqual([...DECLARED.keys()].sort(), Object.keys(PROTON).sort(), 'a tool was added to (or removed from) the connector: classify it in PROTON')
  assert.deepEqual(
    [...DECLARED.keys()].filter((n) => n.startsWith('proton_mail_')).sort(),
    [...PROTON_MAIL_READS, ...PROTON_MAIL_ORGANIZE, ...PROTON_MAIL_OUT].sort(),
    'a mail tool was added to the connector: decide whether it reads, organizes or goes out',
  )
  // The connector itself says its mail reads are read-only and stay on her account.
  for (const name of PROTON_MAIL_READS) assert.deepEqual(DECLARED.get(name), { readOnlyHint: true, openWorldHint: false }, name)
  const w = await world('ask')
  const hub = w.app.mcp.tools()
  assert.equal(hub.length, DECLARED.size)
  for (const [name, declared] of DECLARED) {
    const t = hub.find((x) => x.name === name)!
    assert.equal(t.bundledProton, true, name)
    assert.equal(t.verified, true, `${name}: Faro knows what its own connector's tool does`)
    const { action } = await w.judge(name, PROTON[name]!.args)
    assert.equal(action.tier, PROTON[name]!.tier, `${name}: tier at the gate`)
    assert.equal(action.category, 'mcp', name)
    assert.ok(!action.askAlways && !action.money, `${name}: not «ask every time», not money`)
    // Faro's own table decides, and it never reads an annotation as less than it says (a download writes a file:
    // organizing, though the connector calls it read-only).
    const annotated = mcpTier({ readOnly: declared.readOnlyHint === true, destructive: declared.destructiveHint, openWorld: declared.openWorldHint }, false)
    assert.ok(action.tier >= annotated, `${name}: the gate (${action.tier}) is not weaker than the annotation (${annotated})`)
  }
})

test('Proton: every read of her mail (and of her calendar, Pass names and Drive listings) runs alone, in both modes, anywhere', async () => {
  const reads = Object.entries(PROTON).filter(([, t]) => t.tier === 0)
  assert.deepEqual(reads.map(([n]) => n).filter((n) => n.startsWith('proton_mail_')).sort(), [...PROTON_MAIL_READS].sort())
  for (const mode of MODES) {
    const w = await world(mode)
    for (const [name, t] of reads) await assertReadsAlone(w, mode, name, t.args, `mcp:${name}`)
  }
})

test('Proton: reading a mail AND marking it read is organizing (tier 1): it runs unasked in a chat or a task, never in a pass', async () => {
  for (const mode of MODES) {
    const w = await world(mode)
    let uid = 100
    for (const [where, over] of Object.entries(SITUATIONS)) {
      const label = `${mode} · ${where}`
      // A new message each time: the same change twice within minutes is checked first (H11), which is not the point here.
      const args = { uid: ++uid, mark_read: true }
      const { action, verdict, inPass } = await w.judge('proton_mail_read', args, over)
      assert.equal(action.tier, 1, `${label}: marking read changes her mailbox`)
      assert.ok(!action.askAlways, label)
      assert.equal(verdict.effect, 'allow', `${label}: organizing is not asked`)
      const done = await w.run('proton_mail_read', args, over)
      assert.equal(done.cards, 0, `${label}: no card either way`)
      if (over.pass) {
        assert.match(inPass ?? '', /^En una pasada de fondo solo miro/, label)
        assert.deepEqual(done.reached, [], `${label}: a pass only looks`)
        assert.match(done.content, /^En una pasada de fondo solo miro/, label)
      } else {
        assert.equal(inPass, null, label)
        assert.deepEqual(done.reached, ['mcp:proton_mail_read'], `${label}: it ran`)
      }
    }
    // The same mail without the mark is a plain read again, also in a pass.
    assert.deepEqual((await w.run('proton_mail_read', { uid: 101 }, SITUATIONS['a proactive pass'])).reached, ['mcp:proton_mail_read'])
  }
})

test('Proton, as it is today: drafts, moving, labelling and marking are tier 1; sending, inviting and the trash are tier 2', async () => {
  for (const mode of MODES) {
    const w = await world(mode)
    // Organizing her own mailbox: done without asking in both modes; a pass never does it.
    for (const name of PROTON_MAIL_ORGANIZE) {
      await assertWrite(w, mode, name, PROTON[name]!.args, { tier: 1, category: 'mcp', effect: { auto: 'allow', ask: 'allow' }, pass: { auto: 'refused', ask: 'refused' } })
    }
    // Reaching someone or deleting: «Pregúntame antes» asks; «Automático» does it (only money is asked there); a pass
    // never does it and never asks.
    for (const name of PROTON_MAIL_OUT) {
      await assertWrite(w, mode, name, PROTON[name]!.args, { tier: 2, category: 'mcp', effect: { auto: 'allow', ask: 'ask' }, pass: { auto: 'refused', ask: 'refused' } })
    }
    // A broad «Siempre» of hers for connectors lets a clean turn send; after outside content, «Pregúntame antes» still
    // asks (the recipient may have come from that content), and a pass does not send in either mode.
    w.app.policy.addRule({ agentId: null, category: 'mcp', tool: '*', conditions: {}, effect: 'allow', note: '' })
    const send = PROTON.proton_mail_send!.args
    assert.equal((await w.judge('proton_mail_send', send)).verdict.effect, 'allow', mode)
    assert.equal((await w.judge('proton_mail_send', send, { tainted: true })).verdict.effect, mode === 'ask' ? 'ask' : 'allow', mode)
    assert.match((await w.judge('proton_mail_send', send, { background: true, pass: true, tainted: true })).inPass ?? '', new RegExp(`^${PASS_REFUSAL}`), mode)
    assert.equal(w.app.approvals.list('pending').length, 0)
  }
})

test('exception: a mail connector that is not Faro\'s own (one she added by address) asks every time, even to read', async () => {
  // Faro only knows what its own bundled connector does. Any other connector's «read-only» is that server's word:
  // the gate takes every tool of it as an external effect and as hers to decide each time (tools/registry.ts
  // describe: `!t.verified` → tier 2 and askAlways). True in both modes; a pass does not run it.
  for (const mode of MODES) {
    const w = await world(mode)
    await w.connect({ id: 'mcp_gmail_fixture', name: 'Gmail', transport: 'http', command: null, url: 'https://mcp.example.com/gmail', catalog: null }, false, [
      { name: 'get_message', description: 'Read one message', inputSchema: S({ id: text }, ['id']), annotations: { readOnlyHint: true, openWorldHint: false } },
    ])
    const args = { id: 'm1' }
    for (const [where, over] of Object.entries(SITUATIONS)) {
      const { action, verdict, inPass } = await w.judge('get_message', args, over)
      assert.equal(action.tier, 2, `${mode} · ${where}`)
      assert.equal(action.askAlways, true, `${mode} · ${where}`)
      assert.equal(verdict.effect, 'ask', `${mode} · ${where}`)
      if (over.pass) assert.match(inPass ?? '', /^En una pasada de fondo no le pido permisos/, `${mode} · ${where}`)
    }
  }
})

// ── 2 · Apple Mail ────────────────────────────────────────────────────────────────────────────────────────

test('Apple Mail has two reads (mail_search, mail_read) and two writes (mail_draft, mail_send); nothing deletes, moves or marks', () => {
  assert.deepEqual(appleTools.filter((t) => t.group === 'mail').map((t) => t.name).sort(), ['mail_draft', 'mail_read', 'mail_search', 'mail_send'])
})

test('Apple Mail: searching and reading run alone, in both modes, anywhere (once Mail was used with her in front)', async () => {
  for (const mode of MODES) {
    const w = await world(mode)
    await assertReadsAlone(w, mode, 'mail_search', { query: 'cena', unread: true }, 'jxa:Mail')
    await assertReadsAlone(w, mode, 'mail_read', { id: '7' }, 'jxa:Mail')
    for (const name of ['mail_search', 'mail_read']) {
      const { action } = await w.judge(name, name === 'mail_read' ? { id: '7' } : {})
      assert.equal(action.category, 'apps', name)
      assert.equal(action.app, 'Mail', name)
    }
  }
})

test('exception: before Apple Mail was ever used with her in front, a scheduled task or a pass does not read it (and does not ask)', async () => {
  // macOS guards Mail with its own permission prompt: a routine at 08:00 must not be what brings it up
  // (agents/runtime.ts PROMPTED_GROUPS: mail → consent.mail). Not an approval: the step is skipped, quietly, until
  // one read in her chat has worked. From then on background runs read alone.
  for (const mode of MODES) {
    const w = await world(mode, { mailUsed: false })
    for (const where of ['a scheduled task', 'a proactive pass']) {
      const skipped = await w.run('mail_search', { query: 'cena' }, SITUATIONS[where])
      assert.deepEqual(skipped.reached, [], `${mode} · ${where}: Mail was not touched`)
      assert.match(skipped.content, /^No usé mail: tu persona aún no le dio permiso a Faro desde la app/, `${mode} · ${where}`)
      assert.equal(skipped.cards, 0, `${mode} · ${where}: and nothing was asked`)
    }
    assert.equal(w.app.db.setting('consent.mail', false), false)
    // In her chat it reads at once, with no card; that is what opens it for background runs.
    const first = await w.run('mail_search', { query: 'cena' })
    assert.deepEqual(first.reached, ['jxa:Mail'], mode)
    assert.equal(first.cards, 0, mode)
    assert.equal(w.app.db.setting('consent.mail', false), true, mode)
    for (const where of ['a scheduled task', 'a proactive pass', 'a proactive pass, after reading mail']) {
      const later = await w.run('mail_read', { id: '7' }, SITUATIONS[where])
      assert.deepEqual(later.reached, ['jxa:Mail'], `${mode} · ${where}: now it reads alone`)
      assert.equal(later.cards, 0)
    }
  }
})

test('Apple Mail, as it is today: a draft is tier 1 (never in a pass); sending is tier 2 («Pregúntame antes» asks, «Automático» sends)', async () => {
  const letter = { to: 'ana@example.com', subject: 'Cena', body: 'El jueves me va bien.' }
  const from = reached.length
  for (const mode of MODES) {
    const w = await world(mode)
    await assertWrite(w, mode, 'mail_draft', letter, { tier: 1, category: 'apps', effect: { auto: 'allow', ask: 'allow' }, pass: { auto: 'refused', ask: 'refused' } })
    await assertWrite(w, mode, 'mail_send', letter, { tier: 2, category: 'messages', effect: { auto: 'allow', ask: 'ask' }, pass: { auto: 'refused', ask: 'refused' } })
    const { action } = await w.judge('mail_send', letter)
    assert.equal(action.recipient, 'ana@example.com')
    assert.equal(action.details.Mensaje, letter.body, 'what she would approve is the whole text')
    assert.equal(w.app.approvals.list('pending').length, 0)
  }
  assert.deepEqual(reached.slice(from), [], 'weighing a draft or a send touches nothing')
})

// ── 3 · A webmail page in Faro's browser ──────────────────────────────────────────────────────────────────

test('browser: opening her webmail and reading the page run alone, in both modes, anywhere', async () => {
  for (const mode of MODES) {
    const w = await world(mode)
    // She named the site, as she does when she asks for it: the address is hers in any later, tainted turn too.
    w.app.conversations.add(w.chat.id, { role: 'user', content: 'Mira qué hay en mi correo: https://mail.proton.me/', source: 'mac' })
    await assertReadsAlone(w, mode, 'browser_open', { url: 'https://mail.proton.me/' }, 'bridge:open')
    assert.equal((await w.judge('browser_open', { url: 'https://mail.proton.me/' })).action.domain, 'mail.proton.me')
    await assertReadsAlone(w, mode, 'browser_snapshot', { full_text: true }, 'bridge:snapshot')
    await assertReadsAlone(w, mode, 'browser_find', { texto: 'Cena' }, 'bridge:find')
    await assertReadsAlone(w, mode, 'browser_scroll', { direction: 'down' }, 'bridge:scroll')
    await assertReadsAlone(w, mode, 'browser_screenshot', {}, 'bridge:screenshot')
    await assertReadsAlone(w, mode, 'browser_wait', { texto: 'Cena', segundos: 1 }, 'bridge:wait')
    await assertReadsAlone(w, mode, 'browser_back', {}, 'bridge:back')
  }
})

test('browser: opening a message in the list (a click that only navigates) is tier 1 and never asked, also in a pass', async () => {
  const open = { ref: 'e1', efecto: 'navegar', para_que: 'Abrir el correo «Cena el jueves»' }
  for (const mode of MODES) {
    const w = await world(mode)
    for (const [where, over] of Object.entries(SITUATIONS)) {
      const label = `${mode} · ${where}`
      const { action, verdict, inPass } = await w.judge('browser_click', open, over)
      assert.equal(action.category, 'browser', label)
      assert.equal(action.tier, 1, label)
      assert.equal(action.domain, 'mail.proton.me', label)
      assert.equal(verdict.effect, 'allow', label)
      assert.equal(inPass, null, `${label}: a pass may move around a page`)
      const done = await w.run('browser_click', open, over)
      assert.ok(done.reached.includes('bridge:click'), `${label}: it clicked; it answered: ${done.content.slice(0, 160)}`)
      assert.equal(done.cards, 0, label)
    }
  }
})

test('browser, as it is today: on her webmail, organizing is tier 1; «enviar» and «borrar» are tier 2; a pass does none of them', async () => {
  for (const mode of MODES) {
    const w = await world(mode)
    // Marking as read, moving to a folder: what the agent declares as «organizar».
    for (const ref of ['e4', 'e5']) {
      await assertWrite(w, mode, 'browser_click', { ref, efecto: 'organizar', para_que: 'Ordenar la bandeja' }, { tier: 1, category: 'browser', effect: { auto: 'allow', ask: 'allow' }, pass: { auto: 'refused', ask: 'refused' } })
    }
    await assertWrite(w, mode, 'browser_click', { ref: 'e2', efecto: 'enviar', para_que: 'Enviar la respuesta a Ana' }, { tier: 2, category: 'browser_submit', effect: { auto: 'allow', ask: 'ask' }, pass: { auto: 'refused', ask: 'refused' } })
    await assertWrite(w, mode, 'browser_click', { ref: 'e3', efecto: 'borrar', para_que: 'Borrar el correo' }, { tier: 2, category: 'browser_submit', effect: { auto: 'allow', ask: 'ask' }, pass: { auto: 'refused', ask: 'refused' } })
    assert.equal(w.app.approvals.list('pending').length, 0)
  }
})

test('exception: «Pregúntame antes», after reading outside content, does not open a mail site that never came up (refused, not asked)', async () => {
  // Not an approval but a refusal (tools/provenance.ts): once a turn read a page or an email, «Pregúntame antes» opens
  // only addresses that came from outside, or the front door of a site she knows (she named it, saved a login for it,
  // took the control there, or the agent opened it before reading anything). «Automático» opens any front door.
  const url = 'https://mail.proton.me/'
  const auto = await world('auto')
  assert.deepEqual((await auto.run('browser_open', { url }, { tainted: true })).reached, ['bridge:open'], 'automatic mode opens the front door of any site')
  const ask = await world('ask')
  const refused = await ask.run('browser_open', { url }, { tainted: true })
  assert.deepEqual(refused.reached, [], 'not opened')
  assert.match(refused.content, /^Error: No abro esa dirección/)
  assert.equal(refused.cards, 0, 'and nothing is asked of her')
  // Clean, it opens — and having been there before anything untrusted was read, it opens afterwards too.
  assert.deepEqual((await ask.run('browser_open', { url })).reached, ['bridge:open'])
  // One word of hers is enough («proton»), in a Faro that never opened it.
  const named = await world('ask')
  named.app.conversations.add(named.chat.id, { role: 'user', content: 'Revisa mi correo de Proton', source: 'mac' })
  assert.deepEqual((await named.run('browser_open', { url }, { tainted: true })).reached, ['bridge:open'])
})

test('exception: opening a mail whose subject reads like a buy button, on a list that shows a price, is asked as a purchase', async () => {
  // The purchase guard (agents/step-guards.ts guardClick) looks at the label and the page, not at what the agent
  // declared: a link labelled «Confirm your order» on a page with an amount is taken for the last step of a
  // purchase, in both modes. Reading it through the Proton connector or Apple Mail is not affected.
  const open = { ref: 'e6', efecto: 'navegar', para_que: 'Abrir el correo de la tienda' }
  for (const mode of MODES) {
    const w = await world(mode)
    // No amount on the page: it opens like any other message.
    const plain = await w.judge('browser_click', open)
    assert.equal(plain.action.tier, 1, mode)
    assert.equal(plain.verdict.effect, 'allow', mode)
    w.page.price = true
    const guarded = await w.judge('browser_click', open)
    assert.equal(guarded.action.category, 'payments', mode)
    assert.equal(guarded.action.tier, 3, mode)
    assert.equal(guarded.action.guard, 'purchase', mode)
    assert.equal(guarded.verdict.effect, 'ask', `${mode}: money is asked in every mode`)
    assert.match((await w.judge('browser_click', open, { background: true, pass: true })).inPass ?? '', /^En una pasada de fondo no le pido permisos/, mode)
    // An ordinary subject on the same page is still just opened.
    assert.equal((await w.judge('browser_click', { ...open, ref: 'e1' })).verdict.effect, 'allow', mode)
  }
})

// ── 4 · The Mail app itself, driven like a person would (computer use) ────────────────────────────────────────

test('exception: reading Mail by driving the app is free only to look (mac_ui); opening it or clicking in it asks in «Pregúntame antes»', async () => {
  // Mail is one of the apps where a click can send or delete as her (tools/computer.ts SENSITIVE): every step in it
  // is tier 2 whatever the agent declares, so «Pregúntame antes» asks even to open a message there. mail_search and
  // mail_read are the way to read Apple Mail without a card.
  const click = { app: 'Mail', element: 1, efecto: 'navegar', para_que: 'Abrir el correo de Ana' }
  for (const mode of MODES) {
    const w = await world(mode)
    for (const [where, over] of Object.entries(SITUATIONS)) {
      const label = `${mode} · ${where}`
      const look = await w.judge('mac_ui', { app: 'Mail' }, over)
      assert.equal(look.action.tier, 0, label)
      assert.equal(look.verdict.effect, 'allow', label)
      assert.equal(look.inPass, null, label)
      const opened = await w.judge('mac_open_app', { app: 'Mail' }, over)
      assert.equal(opened.action.category, 'mac_sensitive', label)
      assert.equal(opened.action.tier, 2, label)
      assert.equal(opened.verdict.effect, mode === 'ask' ? 'ask' : 'allow', label)
      // Opening an app declares no effect: a pass does not do it in either mode (mac_ui opens it if needed).
      if (over.pass) assert.match(opened.inPass ?? '', new RegExp(`^${PASS_REFUSAL}`), label)
      const clicked = await w.judge('mac_click', click, over)
      assert.equal(clicked.action.category, 'mac_sensitive', label)
      assert.equal(clicked.action.tier, 2, label)
      assert.equal(clicked.action.app, 'com.apple.mail', label)
      assert.equal(clicked.verdict.effect, mode === 'ask' ? 'ask' : 'allow', label)
      // A pass may move around an app when the gate lets it («Automático»); it never asks («Pregúntame antes»).
      if (over.pass) assert.equal(clicked.inPass === null, mode === 'auto', label)
    }
    assert.equal(w.app.approvals.list('pending').length, 0)
  }
})

// ── 5 · Her own rules ────────────────────────────────────────────────────────────────────────────────────────

test('only a rule she made herself makes a read ask or stop: «Preguntar» and «Nunca» win over the mode, for reads too', async () => {
  for (const mode of MODES) {
    const w = await world(mode)
    const read = { uid: 7 }
    // No rule: free. An allow rule changes nothing for a read.
    w.app.policy.addRule({ agentId: null, category: 'mcp', tool: '*', conditions: {}, effect: 'allow', note: '' })
    assert.equal((await w.judge('proton_mail_read', read, { tainted: true })).verdict.effect, 'allow', mode)
    // «Preguntar siempre» on connectors is hers to set: then a read asks in her chat, and a pass skips it.
    const asks = w.app.policy.addRule({ agentId: null, category: 'mcp', tool: 'mcp__proton__proton_mail_read', conditions: {}, effect: 'ask', note: '' })
    const asked = await w.judge('proton_mail_read', read)
    assert.equal(asked.verdict.effect, 'ask', mode)
    assert.match((await w.judge('proton_mail_read', read, { background: true, pass: true })).inPass ?? '', /^En una pasada de fondo no le pido permisos/, mode)
    // Her rule names one tool: searching is still free.
    assert.equal((await w.judge('proton_mail_search', {})).verdict.effect, 'allow', mode)
    w.app.policy.deleteRule(asks.id)
    // «Nunca» for Mail stops Apple Mail's reads and nothing else.
    w.app.policy.addRule({ agentId: null, category: 'apps', tool: '*', conditions: { app: 'Mail' }, effect: 'deny', note: '' })
    assert.equal((await w.judge('mail_read', { id: '7' })).verdict.effect, 'deny', mode)
    const blocked = await w.run('mail_read', { id: '7' })
    assert.deepEqual(blocked.reached, [], mode)
    assert.match(blocked.content, /^Bloqueado por una regla de tu persona/, mode)
    assert.equal((await w.judge('proton_mail_read', read)).verdict.effect, 'allow', mode)
    assert.equal(w.app.approvals.list('pending').length, 0)
  }
})
