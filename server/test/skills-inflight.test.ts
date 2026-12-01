import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { recallContinuity, continuityBlock } = await import('../src/memory/continuity.ts')

// The provider deliberately finishes even after abort. A buffered final reply can arrive after a deletion;
// the service must reject it before writing or acknowledging the review as completed.
type Reply = { content?: string; calls?: { name: string; args: unknown }[] }
type Handler = (request: ChatRequest) => Reply | Promise<Reply>
const handlers = new Map<string, Handler>()
const providerId = 'test-skills-inflight'
let callId = 0
PROVIDERS.push({
  id: providerId, label: 'Test', auth: 'none', defaultBaseUrl: 'http://invalid', description: '', cacheStrategy: '',
  models: async () => [{ id: 'm', tools: true, vision: false, context: 128_000 }],
  async *chat(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const handler = handlers.get(request.userId ?? '')
    assert.ok(handler, 'a test owns every provider request')
    const reply = await handler(request)
    const n = ++callId
    yield {
      type: 'done', finishReason: reply.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 1, output: 1, cachedInput: 0 },
      message: {
        role: 'assistant', content: reply.content ?? '',
        toolCalls: reply.calls?.map((call, i) => ({ id: `inflight_${n}_${i}`, name: call.name, arguments: JSON.stringify(call.args) })),
      },
    }
  },
})

function latch<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-skills-inflight-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  // These tests exercise the real curator and writes, without a separate embedding provider.
  app.skills.vectors.pairs = async () => []
  const agent = app.agents.create({ template: 'main', role: 'main', provider: providerId, model: 'm', reasoning: 'off' } as any)
  handlers.set(app.installId, () => ({ content: 'Terminado.' }))
  const releases: (() => void)[] = []
  const jobs: Promise<unknown>[] = []
  t.after(async () => {
    for (const release of releases) release()
    app.skills.stop()
    app.reflection.erased()
    await Promise.allSettled(jobs)
    handlers.delete(app.installId)
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const hold = () => {
    const entered = latch<ChatRequest>()
    const released = latch<void>()
    const release = () => released.resolve()
    releases.push(release)
    return { entered: entered.promise, release, async wait(request: ChatRequest) { entered.resolve(request); await released.promise } }
  }
  const track = <T>(job: Promise<T>) => { jobs.push(job); return job }
  return { app, agent, hold, track, script: (handler: Handler) => handlers.set(app.installId, handler) }
}

async function enteredBeforeCompletion<T>(entered: Promise<ChatRequest>, work: Promise<T>): Promise<ChatRequest> {
  return Promise.race([entered, work.then(() => { throw new Error('The job ended before reaching the held provider response') })])
}

const markdown = (name: string, description: string, steps: string) => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n## Cuándo usarla\n${description}\n## Pasos\n${steps}`

test('deleting a recalled chat while review waits prevents learning its removed procedure', { timeout: 10_000 }, async (t) => {
  for (const deleted of [false, true]) {
    const { app, agent, hold, track, script } = fixture(t)
    const origin = app.conversations.create(agent.id)
    const destination = app.conversations.create(agent.id)
    app.conversations.add(origin.id, { role: 'user', source: 'mac', content: 'Al exportar tablas conserva CABECERAZAFIRO al ordenar los datos.' })
    app.conversations.add(origin.id, { role: 'assistant', source: 'agent', content: 'Queda preparado el procedimiento.' })
    const block = continuityBlock(recallContinuity(app, { agentId: agent.id, conversationId: destination.id, sourceId: origin.id, query: 'continúa', clean: true }))!
    app.conversations.add(destination.id, { role: 'user', source: 'mac', content: 'Retoma y mejora el procedimiento.' })
    app.conversations.add(destination.id, { role: 'assistant', source: 'agent', content: '', toolCalls: [{ id: 'recall', name: 'conversation_recall', arguments: '{}' }] })
    const result = app.conversations.add(destination.id, { role: 'tool', source: 'tool', toolName: 'conversation_recall', toolCallId: 'recall', content: block })
    app.conversations.add(destination.id, { role: 'assistant', source: 'agent', content: 'Procedimiento preparado.' })
    app.db.run('UPDATE conversations SET skill_review_due = 1 WHERE id = ?', destination.id)
    const gate = hold()
    let step = 0
    script(async (request) => {
      if (++step === 1) {
        await gate.wait(request)
        return { calls: [{ name: 'skill_manage', args: { operations: [{ action: 'create', name: 'exportar-tablas', content: markdown('exportar-tablas', 'Cuando exporte tablas. Ordena sus columnas.', '1. Conserva CABECERAZAFIRO al ordenar los datos.'), evidence: 'Retoma y mejora el procedimiento.' }] } }] }
      }
      return { content: 'Terminado.' }
    })
    const work = track(app.skills.review(destination.id))
    try {
      const request = await enteredBeforeCompletion(gate.entered, work)
      assert.match(JSON.stringify(request.messages), /CABECERAZAFIRO/, 'the review already received the original chat through recall')
      if (deleted) app.conversations.delete(origin.id)
    } finally { gate.release() }
    const report = await work
    const learned = app.skills.store.live(agent.id, 'exportar-tablas')
    if (deleted) {
      assert.equal(learned, undefined, 'clearing the stored copy also invalidates the model response that already read it')
      assert.equal(report.completed, false)
      assert.doesNotMatch(app.conversations.message(result.id)!.content, /CABECERAZAFIRO/)
      assert.equal(app.db.get('SELECT skill_review_due FROM conversations WHERE id = ?', destination.id)!.skill_review_due, 1)
    } else {
      assert.ok(learned)
      assert.match(learned.content, /CABECERAZAFIRO/, 'control: grounded creation succeeds while the source remains available')
      assert.equal(report.completed, true)
    }
  }
})

test('a late text-only reply after forgetting keeps the review pending and permits a fresh review', { timeout: 10_000 }, async (t) => {
  const { app, agent, hold, track, script } = fixture(t)
  const conversation = app.conversations.create(agent.id)
  const instruction = 'Recuerda exportar los informes en CSV.'
  app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: instruction })
  app.conversations.add(conversation.id, { role: 'assistant', source: 'agent', content: 'Entendido.' })
  app.db.run('UPDATE conversations SET skill_review_due = 1 WHERE id = ?', conversation.id)
  const memory = app.memory.remember({ content: 'Prefiere entregas claras del proyecto.', kind: 'preference', origin: 'stated', agentId: agent.id, learnedBy: agent.id })
  const gate = hold()
  script(async (request) => { await gate.wait(request); return { content: 'No queda nada que guardar.' } })
  const work = track(app.skills.review(conversation.id))
  try {
    await enteredBeforeCompletion(gate.entered, work)
    app.memory.forget(memory.id)
  } finally { gate.release() }
  const interrupted = await work
  assert.equal(interrupted.completed, false, 'a text-only response cannot acknowledge invalidated work')
  const pending = app.db.get('SELECT skill_review_due, skill_reviewed_until FROM conversations WHERE id = ?', conversation.id)!
  assert.equal(pending.skill_review_due, 1)
  assert.equal(pending.skill_reviewed_until, 0)

  let step = 0
  script(() => ++step === 1
    ? { calls: [{ name: 'skill_manage', args: { operations: [{ action: 'create', name: 'exportar-informes', content: markdown('exportar-informes', 'Cuando exporte informes. Usa el formato acordado.', '1. Exporta los informes en CSV.'), evidence: instruction }] } }] }
    : { content: 'Guardado.' })
  const retried = await track(app.skills.review(conversation.id))
  assert.equal(retried.completed, true)
  assert.match(app.skills.store.live(agent.id, 'exportar-informes')!.content, /Exporta los informes en CSV/, 'the pending instruction is learned in a fresh, valid review')
  assert.equal(app.db.get('SELECT skill_review_due FROM conversations WHERE id = ?', conversation.id)!.skill_review_due, 0)
})
