import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tool } from '../src/tools/types.ts'
import { cloudflareTerminal } from './fixtures/cloudflare-terminal.ts'

/*
 * P0.2 of the Muse audit (docs/proactividad-v3.md §2): the result contract gains `effect` (none/sent/observed/
 * unknown) and `next` (none/observe/select_target/fix_request/user_action/report), optional and additive. Absence
 * keeps meaning «not declared», never success; `observed` means a change was seen, not that the task succeeded.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { toolResultMessage } = await import('../src/tools/types.ts')
const { publicMessage } = await import('../src/agents/conversations.ts')
const { legacyBrowserOutcome } = await import('../../shared/tool-outcome.ts')
const { browserTools } = await import('../src/tools/browser.ts')

const tool = (name: string) => browserTools.find((t) => t.name === name)! as Tool<any>

PROVIDERS.push({
  id: 'fixture-efecto', label: 'Fixture effect', auth: 'none', defaultBaseUrl: 'http://invalid.test', description: '', cacheStrategy: '',
  async *chat() { throw new Error('the fixture never calls a model') },
  async models() { return [{ id: 'm', tools: true, vision: false }] },
})

function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-efecto-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fixture-efecto', model: 'm' } as any)
  const chat = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: chat.id, runId: 'run-efecto', depth: 0, tainted: false, signal: new AbortController().signal } as any
  t.after(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, ctx }
}

const changed = (mode: string) => ({
  url: 'https://fixture.test',
  title: 'Example',
  ...(mode === 'same' ? { text: 'Sin cambios', unchanged: true } : mode === 'loading' ? { text: '', loading: true } : { text: 'Pago confirmado' }),
})

test('P0.2 · the receipt keeps outcome and adds effect/next; unknown values are dropped, never defaulted', () => {
  const receipt = toolResultMessage({ content: 'Original', outcome: 'unverified', effect: 'unknown', next: 'observe' })
  assert.equal(receipt.meta?.outcome, 'unverified')
  assert.equal(receipt.meta?.effect, 'unknown')
  assert.equal(receipt.meta?.next, 'observe')
  assert.match(receipt.content, /^No pude confirmar el resultado de este paso\./)
  assert.deepEqual(toolResultMessage({ content: 'Nada declarado' }), { content: 'Nada declarado' })
  assert.deepEqual(toolResultMessage({ content: 'x', effect: 'verified' as any, next: 'retry' as any }), { content: 'x' })
  // The public projection carries them and still hides the private metadata.
  const message: any = { id: 'm1', role: 'tool', content: 'c', context: 'private', meta: { outcome: 'blocked', effect: 'observed', next: 'report', private: 'secret' } }
  const out = publicMessage(message)
  assert.equal(out.outcome, 'blocked')
  assert.equal(out.effect, 'observed')
  assert.equal(out.next, 'report')
  assert.equal('meta' in out, false)
  assert.equal('context' in out, false)
})

test('P0.2 · legacy receipts still classify the same (no regression)', () => {
  assert.equal(legacyBrowserOutcome('browser_click', 'Cloudflare rechazó la verificación (código 600010). La página sigue bloqueada.'), 'blocked')
  assert.equal(legacyBrowserOutcome('browser_click', 'Tu persona te devolvió el control del navegador, pero no pude leer cómo quedó.'), 'unverified')
  assert.equal(legacyBrowserOutcome('browser_snapshot', 'Cloudflare rechazó la verificación (código 600010). La página sigue bloqueada.'), 'blocked', 'old receipts of any browser tool keep their words: no regression')
  assert.equal(legacyBrowserOutcome('browser_click', 'Hecho: el pago salió bien.'), undefined)
})

test('P0.2 · an action whose page did not change is unverified + unknown + observe; one that changed is observed', async t => {
  const { app, ctx } = setup(t)
  let mode = 'lost'
  ;(app as any).bridge.call = async (op: string) => {
    if (op === 'wait') return { url: 'https://fixture.test', title: 'Example', met: true, waited: 1000 }
    if (op === 'snapshot') {
      if (mode === 'lost') throw Error('read lost')
      return { ...changed(mode), documentId: 'doc-1' }
    }
    return {}
  }
  const wait = tool('browser_wait')
  for (const [state, effect, next] of [
    ['lost', 'unknown', 'observe'],
    ['same', 'unknown', 'observe'],
    ['loading', 'unknown', 'observe'],
  ] as const) {
    mode = state
    const r: any = await wait.run({ segundos: 1 }, ctx)
    assert.equal(r.outcome, 'unverified', state)
    assert.equal(r.effect, effect, state)
    assert.equal(r.next, next, state)
    assert.match(r.content, /comprueba|consulta|Espera/i)
    assert.doesNotMatch(r.content, /Hecho|completad[oa]/i)
  }
  mode = 'changed'
  const ok: any = await wait.run({ segundos: 1 }, ctx)
  assert.equal(ok.outcome, undefined)
  assert.equal(ok.effect, 'observed')
  assert.equal(ok.next, 'none')
  assert.match(String(toolResultMessage(ok).meta?.effect ?? ''), /observed/)
})

test('P0.2 · a pure read has no effect; a verification rejection is blocked and none: hers to retry once, then report', async t => {
  const { app, ctx } = setup(t)
  let page: any = { ...changed('changed'), documentId: 'doc-1' }
  ;(app as any).bridge.call = async (op: string) => (op === 'snapshot' ? page : {})
  const snapshot = tool('browser_snapshot')
  const read: any = await snapshot.run({}, ctx)
  assert.equal(read.outcome, undefined)
  assert.equal(read.effect, 'none')
  assert.equal(read.next, undefined)

  page = { ...cloudflareTerminal, documentId: 'doc-2' }
  // Cloudflare's generic failure («Retry: Yes»): the first one leaves her one retry, so the next move is hers.
  const retryable: any = await snapshot.run({}, ctx)
  assert.equal(retryable.outcome, 'blocked')
  assert.equal(retryable.effect, 'none', 'a read did not send anything')
  assert.equal(retryable.next, 'user_action', 'she may try once more on a reloaded page')
  assert.equal(retryable.endTurn, undefined)
  // With that retry spent on this site, the same read is the end.
  app.db.setSetting(`browser.verificationAttempt:${ctx.conversationId}:${ctx.agent.id}`, { document: 'spent', domain: new URL(cloudflareTerminal.url).hostname, outcome: 'blocked', retried: true })
  const blocked: any = await snapshot.run({}, ctx)
  assert.equal(blocked.outcome, 'blocked')
  assert.equal(blocked.effect, 'none', 'a read did not send anything')
  assert.equal(blocked.next, 'report', 'Cloudflare rejected it again: there is nothing more to do here')
  assert.equal(blocked.endTurn, true)
})

test('P0.2 · an MCP call with a lost reply is unknown + observe (never replayed); a blocked one is none + fix_request', async t => {
  const { app } = setup(t)
  const agent = app.agents.main()!
  const { toolsFor } = await import('../src/tools/registry.ts')
  const { McpCallBlocked, McpCallUnverified } = await import('../src/services/mcp.ts')
  const synthetic = {
    serverId: 'srv_fixture',
    server: 'Fixture',
    name: 'probe',
    qualified: 'mcp__fixture__probe',
    description: 'fixture',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    binding: 'binding',
    verified: true,
    readOnly: false,
    bundledProton: false,
    validateInput: () => ({ valid: true }),
  }
  ;(app as any).mcp.tools = () => [synthetic]
  ;(app as any).mcp.servers = () => [{ id: 'srv_fixture', name: 'Fixture', enabled: true, catalogId: null, url: null, command: null, args: [] }]
  const app2: any = app
  app2.db.setSetting('autonomy', 'auto')
  app2.policy.addRule({ agentId: null, category: '*', tool: '*', conditions: {}, effect: 'allow', note: '' })
  const chat = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: chat.id, runId: 'run-mcp', depth: 0, tainted: false, signal: new AbortController().signal } as any
  const tool = toolsFor(app, agent).find((x) => x.name === synthetic.qualified)!
  assert.ok(tool, 'the synthetic connector tool is offered')
  let sent = 0
  ;(app.mcp as any).call = async () => {
    sent++
    throw new McpCallUnverified('El conector no confirmó la llamada')
  }
  const lost: any = await tool.run({}, ctx)
  assert.equal(sent, 1, 'it was sent once; the manager does not replay it')
  assert.equal(lost.outcome, 'unverified')
  assert.equal(lost.effect, 'unknown')
  assert.equal(lost.next, 'observe')
  ;(app.mcp as any).call = async () => {
    throw new McpCallBlocked('El catálogo cambió: vuelve a leerlo')
  }
  const blocked: any = await tool.run({}, ctx)
  assert.equal(blocked.outcome, 'blocked')
  assert.equal(blocked.effect, 'none', 'blocked before dispatch: nothing was sent')
  assert.equal(blocked.next, 'fix_request')
})
