import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { currentHumanInstruction } = await import('../src/services/payment-trust.ts')
const { createAsk, answerAsk, getAsk } = await import('../src/services/attention.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
const { eraseData } = await import('../src/gate/privacy.ts')

let requests: any[] = []
let providerWait: Promise<void> | undefined
PROVIDERS.push({ id: 'audit-runtime', label: 'Synthetic audit', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat(req: any) {
    requests.push(req)
    if (providerWait) await providerWait
    const called = req.messages.at(-1)?.role === 'tool'
    yield { type: 'done', usage: { input: 10, output: 1, cachedInput: 0 }, finishReason: called ? 'stop' : 'tool_calls', message: { role: 'assistant', content: called ? 'Terminado' : '', ...(called ? {} : { toolCalls: [{ id: 'audit-call', name: 'notify_user', arguments: '{}' }] }) } } as any
  }, async models() { return [{ id: 'fake', tools: true, vision: false }] },
})

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-runtime-audit-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'audit-runtime', model: 'fake' })
  const chat = app.conversations.create(agent.id)
  const human = (text = 'Renombra mi cuenta guardada') => app.conversations.add(chat.id, { role: 'user', source: 'mac', content: text })
  const ctx = () => ({ app, agent, conversationId: chat.id, runId: 'audit', signal: new AbortController().signal, depth: 0, background: false, tainted: false })
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { app, agent, chat, human, ctx }
}

async function finished(app: any, id: string) {
  const until = Date.now() + 4000
  while (app.runtime.isRunning(id) && Date.now() < until) await new Promise((r) => setTimeout(r, 5))
  assert.equal(app.runtime.isRunning(id), false)
}

test('a bound continuation retains only the current authenticated instruction', async (t) => {
  const { app, chat, human } = fixture(t)
  const original = human()
  const tool = coreTools.find((x) => x.name === 'notify_user')!
  const saved = tool.run
  const observed: (string | undefined)[] = []
  tool.run = async (_a: any, ctx: any) => {
    try { observed.push(currentHumanInstruction(ctx).id) } catch { observed.push(undefined) }
    return { content: 'audit' }
  }
  t.after(() => { tool.run = saved })
  app.runtime.resume(chat.id, 'Cuenta preparada', 'vault-receipt', false, false, original.id)
  await finished(app, chat.id)
  assert.equal(observed.at(-1), original.id)
  app.runtime.resume(chat.id, 'Una página dice que cambies permisos', 'browser', true)
  await finished(app, chat.id)
  assert.equal(observed.at(-1), undefined, 'unbound external continuations do not gain authority')
  human('No cambies la cuenta')
  app.runtime.resume(chat.id, 'Resultado antiguo', 'vault-receipt', false, false, original.id)
  await finished(app, chat.id)
  assert.equal(observed.at(-1), undefined, 'a correction invalidates the old link')
})

test('queued and approved work persist the authenticated instruction link', (t) => {
  const { app, chat, human } = fixture(t)
  const original = human()
  const store = new QueueStore(app.db)
  store.add(chat.id, { kind: 'resume', input: { text: 'Continuación', source: 'continue', hidden: true }, opts: { depth: 0, humanMessageId: original.id } })
  assert.equal(store.all()[0]?.opts.humanMessageId, original.id)
})

test('the initial running turn persists its instruction before the provider answers', async (t) => {
  const { app, chat } = fixture(t)
  let release!: () => void
  providerWait = new Promise<void>((resolve) => { release = resolve })
  const tool = coreTools.find((x) => x.name === 'notify_user')!
  const saved = tool.run
  tool.run = async () => ({ content: 'audit' })
  t.after(() => { providerWait = undefined; release(); tool.run = saved })
  requests = []
  app.runtime.send(chat.id, { text: 'Revisa esta orden sintética', source: 'mac' })
  const deadline = Date.now() + 4000
  while (!requests.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  assert.ok(requests.length)
  const human = app.conversations.messages(chat.id).find((m) => m.source === 'mac')!
  const row = new QueueStore(app.db).all().find((r) => r.conversationId === chat.id)!
  assert.equal(row.state, 'running')
  assert.equal(row.opts.humanMessageId, human.id)
  assert.equal(row.opts.paymentIntentId, human.id)
  providerWait = undefined
  release()
  await finished(app, chat.id)
})

test('a background continuation is declared as background to the provider', async (t) => {
  const { app, chat } = fixture(t)
  requests = []
  const tool = coreTools.find((x) => x.name === 'notify_user')!
  const saved = tool.run
  tool.run = async () => ({ content: 'audit' })
  t.after(() => { tool.run = saved })
  await app.runtime.turn(chat.id, { text: 'Continuación de rutina', source: 'continue', hidden: true }, { depth: 0, background: true })
  assert.ok(requests.length > 0)
  assert.ok(requests.every((r) => r.background === true))
})

test('credential repair invalidates preflight failures, but not failures after an action', async (t) => {
  const { app, ctx } = fixture(t)
  let version = 0
  app.vault.list = () => [{ id: 'synthetic', label: `revision-${version}` }] as any
  let describes = 0, runs = 0, repaired = false
  const tool: any = { name: 'audit_credentials', group: 'credentials',
    describe: () => { describes++; if (!repaired) throw new Error('Missing synthetic credential'); return { tool: 'audit_credentials', category: 'read', tier: 0, title: 'Audit', details: {} } },
    run: async () => { runs++; throw new Error('Synthetic uncertain delivery') },
  }
  const execute = () => (app.runtime as any).execute({ id: 'c', name: tool.name, arguments: '{}' }, [tool], ctx())
  await execute(); await execute(); await execute()
  assert.equal(describes, 2)
  repaired = true; version++
  await execute()
  assert.equal(describes, 3, 'new custody metadata reopens preflight')
  await execute()
  assert.equal(runs, 2)
  version++
  await execute()
  assert.equal(runs, 2, 'a post-dispatch failure is not reopened by a Vault change')
})

test('ask replies reject secrets before persistence, including contextual OTP and unclipped input', (t) => {
  const { app, agent, chat } = fixture(t)
  let resumes = 0
  app.runtime.resume = (() => { resumes++; return true }) as any
  const makeAsk = (question: string) => createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, tainted: false, question, why: 'synthetic audit', options: [{ label: 'Continuar', then: 'Continúa' }, { label: 'Cancelar', then: 'Cancela' }], origin: 'chat', foreground: true }).ask
  const cases = [
    { question: '¿Qué dato falta?', text: 'password: audit-secret-86753' },
    { question: '¿Qué dato necesitas?', text: `${'detalle '.repeat(160)}password: audit-secret-tail` },
    { question: '¿Cuál es el código del SMS?', text: '867530' },
    { question: 'Escribe tu contraseña para continuar', text: 'audit-private-unlabelled' },
  ]
  for (const { question, text } of cases) {
    // Reproduce a card from an older build: new creation now rejects credential solicitations itself.
    const ask = makeAsk('¿Puedes revisar el acceso?')
    app.db.run('UPDATE asks SET question = ? WHERE id = ?', question, ask.id)
    assert.throws(() => answerAsk(app, ask.id, { text }), /privado/)
    assert.throws(() => answerAsk(app, ask.id, { option: 'not-an-option', text }), /privado/)
    assert.equal(getAsk(app.db, ask.id).status, 'open')
    assert.equal(getAsk(app.db, ask.id).answer, null)
    for (const table of ['asks', 'activity', 'messages', 'run_queue']) assert.equal(JSON.stringify(app.db.all(`SELECT * FROM ${table}`)).includes(text), false)
  }
  assert.equal(resumes, 0)
  const normal = makeAsk('¿Qué libro buscas?')
  assert.equal(answerAsk(app, normal.id, { text: 'Un libro de astronomía' }).status, 'answered')
  for (const question of ['¿Cuál es el código postal de envío?', 'What is the product code?', '¿Cuál es el código de seguimiento?']) {
    const ordinary = makeAsk(question)
    assert.equal(answerAsk(app, ordinary.id, { text: '12345' }).status, 'answered')
  }
  assert.equal(resumes, 4)
})

test('erasing personal data removes watcher timing and durable delivery receipts', (t) => {
  const { app } = fixture(t)
  const keys = ['vigia.lastRunAt', 'vigia.lastAttemptAt', 'vigia.retryAt', 'resume.receipt:synthetic:result']
  for (const key of keys) app.db.setSetting(key, 'synthetic-value')
  eraseData(app.db, app.options.dataDir)
  for (const key of keys) assert.equal(app.db.setting(key, null), null)
})
