import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import WebSocket from 'ws'
import { Auth } from '../src/api/auth.ts'
import { attachSockets } from '../src/api/ws.ts'
import { createApi } from '../src/api/http.ts'
import { toolResultMessage, type Tool } from '../src/tools/types.ts'
import { publicMessage } from '../src/agents/conversations.ts'
import { createAsk, answerAsk, getAsk } from '../src/services/attention.ts'
import { bus } from '../src/bus.ts'
import { cloudflareTerminal } from './fixtures/cloudflare-terminal.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { browserTools } = await import('../src/tools/browser.ts')

PROVIDERS.push({ id: 'audit-result', label: 'Synthetic result', auth: 'none', defaultBaseUrl: 'http://invalid.test', description: '', cacheStrategy: '',
  async *chat(req: any) {
    const called = req.messages.at(-1)?.role === 'tool'
    yield { type: 'done', usage: { input: 1, output: 1, cachedInput: 0 }, finishReason: called ? 'stop' : 'tool_calls', message: { role: 'assistant', content: called ? 'Resultado recibido' : '', ...(called ? {} : { toolCalls: [{ id: 'result-call', name: 'browser_verification', arguments: '{}' }] }) } } as any
  }, async models() { return [{ id: 'fake', tools: true, vision: false }] },
})

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-result-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('autonomy', 'auto')
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'audit-result', model: 'fake' })
  const chat = app.conversations.create(agent.id)
  const ctx: any = { app, agent, conversationId: chat.id, runId: 'fixture', depth: 0, tainted: false, signal: new AbortController().signal }
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { app, chat, ctx }
}

test('real runtime stores terminal handback outcome and serves the same receipt over authenticated WS and reconnect HTTP', async t => {
  const { app, chat } = fixture(t)
  const auth = new Auth(app.db, { admin: 'fixture-admin', strong: 'fixture-strong', bridge: 'fixture-bridge' })
  const server = createServer(createApi(app, auth, { get: () => ({}), set() {} }))
  const hub = attachSockets(server, app, auth)
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as any).port}`
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/events')
  t.after(async () => { socket.terminate(); hub.close(); await new Promise<void>(r => server.close(() => r())) })
  await once(socket, 'open')
  const events: any[] = []
  socket.on('message', raw => events.push(JSON.parse(String(raw))))
  socket.send(JSON.stringify({ type: 'auth', token: 'fixture-admin' }))
  await until(() => events.some(e => e.type === 'ready'))
  const calls: string[] = []
  let held = false, returned = false
  const before = { url: cloudflareTerminal.url, title: 'Just a moment…', text: 'Cloudflare\nVerify you are human\nRay ID: fixture', elements: '' }
  app.bridge.control = () => held ? { controlId: 'fixture-held', reason: 'handoff' } as any : undefined
  app.bridge.call = (async (op: string) => {
    calls.push(op)
    if (op === 'takeover') { held = true; return { controlId: 'fixture-held' } }
    return { ...(returned ? cloudflareTerminal : before), documentId: 'fixture-doc', password: false }
  }) as any
  app.bridge.waitForHandback = async () => { held = false; returned = true; return 'returned' }
  app.notifications.send = () => undefined as any
  app.runtime.send(chat.id, { text: `Revisa la página ${before.url}`, source: 'mac' })
  await until(() => !app.runtime.isRunning(chat.id))
  await until(() => events.some(e => e.type === 'message.created' && e.message?.role === 'tool'))
  const stored = app.conversations.messages(chat.id).find(m => m.role === 'tool')!
  assert.equal(stored.meta?.outcome, 'blocked')
  assert.match(stored.content, /^No pude completar este paso\./)
  assert.match(stored.content, /600010/)
  assert.equal(calls.filter(op => op === 'takeover').length, 1)
  assert.equal(calls.includes('open'), false)
  const live = events.find(e => e.type === 'message.created' && e.message?.id === stored.id).message
  assert.equal(live.outcome, 'blocked')
  assert.equal('meta' in live, false)
  socket.close(); await once(socket, 'close')
  const response = await fetch(`${origin}/api/conversations/${chat.id}/messages`, { headers: { authorization: 'Bearer fixture-admin' } })
  assert.equal(response.status, 200)
  const reloaded = (await response.json() as any[]).find(m => m.id === stored.id)
  assert.deepEqual(reloaded, live)
  // Client29 ignores unknown fields but its old failure-prefix rule cannot render this receipt as success.
  assert.match(reloaded.content, /^(Error\b|No pude\b)/)
})

test('unknown external write preserves retry protection, does not record a confirmed purchase, and deferred text never claims completion', async t => {
  const { app, chat, ctx } = fixture(t), runtime = app.runtime as any
  let writes = 0, purchases = 0
  app.vault.recordPurchase = () => { purchases++; return undefined as any }
  const action: any = { tool: 'fixture_write', category: 'payments', tier: 3, effect: 'pagar', title: 'Fixture write', domain: 'fixture.test', details: {} }
  const tool: any = { name: action.tool, group: 'browser', describe: () => action, run: async () => { writes++; throw Error('reply lost') } }
  const track = { failed() {}, retryKey: 'fixture' }
  const result = await runtime.runGranted(tool, {}, ctx, action, { approvalId: 'fixture', ruleId: null }, track)
  assert.equal(result.outcome, 'unverified')
  assert.equal(writes, 1); assert.equal(purchases, 0)
  assert.match(runtime.repeated(chat.id, action, {}), /quedó sin confirmar/)
  assert.doesNotMatch(runtime.repeated(chat.id, action, {}), /Ya hiciste/)
  const deferred = await runtime.runApprovedStep(chat.id, { tool: { ...tool, group: 'test', run: async () => result }, args: {}, action, ctx, title: action.title, approvalId: 'fixture', track }, ctx.signal)
  assert.match(deferred.text, /No pude confirmar/)
  assert.doesNotMatch(deferred.text, /ya lo hice/)
})

test('an iMessage whose app timed out reaches the runtime as unknown, not as a failure to retry, and nothing new stops the next call', async t => {
  const { chat, ctx } = fixture(t), runtime = ctx.app.runtime as any
  const { imessageSend, runner, AppleTimeout } = await import('../src/tools/apple.ts')
  const real = runner.applescript
  t.after(() => { runner.applescript = real })
  let sends = 0
  runner.applescript = async () => { sends++; throw new AppleTimeout('Mensajes tardó demasiado en responder (más de 30 s).') }
  const action: any = { tool: 'imessage_send', category: 'messages', tier: 2, title: 'Enviar mensaje a Ana', details: { Para: 'Ana', Mensaje: 'hola' }, recipient: '+34600112233', app: 'Messages' }
  const result = await runtime.runGranted(imessageSend, { to: 'Ana', text: 'hola' }, ctx, action, { approvalId: null, ruleId: null }, { failed() {}, retryKey: 'fixture' })
  assert.equal(sends, 1)
  assert.equal(result.outcome, 'unverified')
  assert.doesNotMatch(result.content, /vuelve a intentarlo/)
  assert.match(toolResultMessage(result).content, /^No pude confirmar el resultado de este paso\. .*pudo haberse enviado/)
  // What to do next stays the model's call: the result says what is known, it adds no stop of its own.
  assert.equal(runtime.repeated(chat.id, action, {}), undefined)
  // Hoy says it was tried, never that it was sent.
  const { doneForYou, SAID_TOOLS } = await import('../src/services/today.ts')
  assert.deepEqual(doneForYou(ctx.app.activity.said(SAID_TOOLS)).map((d: any) => d.text), ['Intenté escribirle a Ana, sin confirmar'])
})

test('normal fresh browser result stays normal; failed/unchanged read is unverified and does not suggest another submit', async t => {
  const { app, ctx } = fixture(t)
  const wait = browserTools.find(t => t.name === 'browser_wait')! as Tool<any>
  let mode = 'fresh'
  app.bridge.call = (async (op: string) => {
    if (op === 'snapshot' && mode === 'lost') throw Error('read lost')
    return { url: 'https://fixture.test', title: 'Example', text: 'Your request is recorded', ...(mode === 'same' ? { unchanged: true } : {}) }
  }) as any
  const fresh = await wait.run({ segundos: 1 }, ctx)
  assert.equal(fresh.outcome, undefined)
  for (mode of ['lost', 'same']) {
    const result = await wait.run({ segundos: 1 }, ctx)
    assert.equal(result.outcome, 'unverified')
    assert.match(result.content, /comprueba|consulta/)
    assert.doesNotMatch(result.content, /quizá hace falta|o pulsar otro elemento/)
  }
})

test('public projection allowlists the contract without exposing private metadata or changing legacy messages', () => {
  for (const value of ['blocked', 'unverified', 'verified', { status: 'blocked' }, undefined]) {
    const message: any = { id: 'fixture', role: 'tool', content: 'legacy', context: 'private', meta: { outcome: value, private: 'secret', visual: { kind: 'fixture' } } }
    const out = publicMessage(message)
    assert.equal(out.outcome, value === 'blocked' || value === 'unverified' ? value : undefined)
    assert.equal('meta' in out, false); assert.equal('context' in out, false)
    assert.deepEqual(out.visual, { kind: 'fixture' })
  }
  const result = toolResultMessage({ content: 'Original receipt', outcome: 'unverified', visual: { kind: 'fixture' } as any })
  assert.equal(toolResultMessage({ ...result, outcome: 'unverified' }).content, result.content)
  assert.deepEqual(toolResultMessage({ content: 'legacy' }), { content: 'legacy' })
})

for (const outcome of ['blocked', 'unverified'] as const) test(`a follow-up card keeps ${outcome} despite a later normal call and an optimistic model sentence`, t => {
  const { app, chat, ctx } = fixture(t)
  app.runtime.resume = (conversationId, text) => {
    app.conversations.add(conversationId, { role: 'user', content: text, source: 'ask', hidden: true })
    app.conversations.add(conversationId, { role: 'tool', content: 'Fixture result', toolName: 'browser_click', meta: { outcome }, source: 'tool' })
    app.conversations.add(conversationId, { role: 'tool', content: 'Read something else', toolName: 'browser_click', source: 'tool' })
    app.conversations.add(conversationId, { role: 'assistant', content: 'Hecho: todo salió bien.', source: 'model' })
    bus.publish({ type: 'run.finished', conversationId })
    return true
  }
  const made = createAsk(app, { agentId: ctx.agent.id, originConversationId: chat.id, conversationId: chat.id, tainted: false, origin: 'background', foreground: true,
    question: '¿Reviso el resultado de prueba?', options: [{ etiqueta: 'Revisar', entonces: 'Reviso el resultado pendiente.' }, { etiqueta: 'Dejarlo', entonces: 'No hago nada más.' }] })
  answerAsk(app, made.ask.id, { option: 'o1' })
  const receipt = getAsk(app.db, made.ask.id).outcome!
  assert.equal(receipt.status, 'failed')
  assert.match(receipt.text, outcome === 'blocked' ? /bloqueado/ : /sin confirmar/)
  assert.doesNotMatch(receipt.text, /Hecho|todo salió bien/)
})

async function until(check: () => boolean) {
  const end = Date.now() + 5000
  while (!check() && Date.now() < end) await new Promise(r => setTimeout(r, 5))
  assert.ok(check(), 'fixture completed before deadline')
}
