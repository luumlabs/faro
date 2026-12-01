// A turn cut while its answer is being written (her «Detener», Faro closing for an update): what she saw is kept, and
// the cut is still closed like any other — the task's progress says it stopped, and when Faro closed she reads that it
// was interrupted and can say «sigue».
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')

let plan: (req: any) => { deltas?: string[]; hold?: boolean; text?: string; calls?: { name: string; args: unknown }[] } = () => ({ text: 'ok' })
let n = 0
PROVIDERS.push({
  id: 'fake-corte', label: 'Fake', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat(req: any) {
    const p = plan(req)
    for (const d of p.deltas ?? []) yield { type: 'text', delta: d }
    if (p.hold) await new Promise((_, rej) => req.signal?.addEventListener('abort', () => rej(req.signal.reason ?? new Error('aborted')), { once: true }))
    const k = ++n
    yield { type: 'done', finishReason: p.calls?.length ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: p.text ?? '', toolCalls: p.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
  },
  async models() { return [{ id: 'm', tools: true, vision: false }] },
} as any)

const tool = coreTools.find((t: any) => t.name === 'task_list')!
const original = tool.run
;(tool as any).run = async () => ({ content: 'Sin tareas.' })
const dirs: string[] = []
after(() => {
  ;(tool as any).run = original
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 6000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await sleep(5)
  }
}

function boot() {
  const d = mkdtempSync(join(tmpdir(), 'faro-corte-'))
  dirs.push(d)
  const app = new App({ dataDir: d })
  app.db.setSetting('memory.model', { provider: 'fake-corte', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const main = app.agents.list().find((a: any) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-corte', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-corte', model: 'm', reasoning: 'off' } as any)
  return { app, main: app.agents.get(main.id) }
}

/** A turn that runs one step, then streams its answer and is cut in the middle of it. */
async function cutWhileWriting(stop: (app: any, conversationId: string) => void) {
  const { app, main } = boot()
  const c = app.conversations.create(main.id)
  let written = 0
  plan = (req) => (req.messages.at(-1)?.role === 'tool' ? { deltas: ['Encontré ', 'tres vuelos baratos'], hold: true } : { calls: [{ name: 'task_list', args: {} }] })
  const stream = (await import('../src/bus.ts')).bus.subscribe((e: any) => {
    if (e.type === 'message.delta' && e.kind === 'text' && e.conversationId === c.id) written++
  })
  app.runtime.send(c.id, { text: 'Busca vuelos a Lisboa para el viernes y compáralos', source: 'iphone' })
  await until(() => written >= 2)
  stop(app, c.id)
  await until(() => !app.runtime.isRunning(c.id))
  stream()
  const thread = app.conversations.messages(c.id).filter((m: any) => m.role === 'assistant' && m.content).map((m: any) => [m.source, m.content])
  const progress = app.conversations.get(c.id).taskProgress?.status
  app.db.close()
  return { thread, progress }
}

test('Faro closing while it writes an answer: she keeps what she saw, reads that it was cut, and its task is not left running', async () => {
  const { thread, progress } = await cutWhileWriting((app) => app.runtime.stopAll())
  const last = thread.at(-2)
  assert.deepEqual(last, ['stopped', 'Encontré tres vuelos baratos…'], 'the words she already saw are kept')
  assert.equal(thread.at(-1)?.[0], 'interrupted')
  assert.match(String(thread.at(-1)?.[1]), /Faro se cerró mientras trabajaba en esto.*«sigue»/)
  assert.equal(progress, 'paused')
})

test('her «Detener» while it writes: what she saw stays, nothing more is said, and its task says it was stopped', async () => {
  const { thread, progress } = await cutWhileWriting((app, id) => app.runtime.stop(id))
  assert.deepEqual(thread.at(-1), ['stopped', 'Encontré tres vuelos baratos…'])
  assert.equal(thread.filter(([source]: string[]) => source === 'stop').length, 0, 'no «Detenido» under words that already end in «…»')
  assert.equal(progress, 'stopped')
})
