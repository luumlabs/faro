// A note written from an incognito chat reaches an ordinary chat's turn: that turn thinks with her own model and the
// chat is marked up to there (skill_blocked_seq). A later compaction that folds that turn never reads the note (an
// incognito note keeps nothing, not even in a summary), and is read by her own model, as that turn was. Invented data.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const W = '../src'
process.env.FARO_SECRETS = 'file'
const { App } = await import(`${W}/app.ts`)
const { PROVIDERS } = await import(`${W}/providers/catalog.ts`)

for (const id of ['fake-suyo', 'fake-memoria']) {
  PROVIDERS.push({
    id, label: id, auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
    async *chat() {
      yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'Entendido.' } }
    },
    async models() {
      return [{ id: 'm', tools: true, vision: false }]
    },
  } as any)
}

const dirs: string[] = []
after(() => {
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

test('a later compaction never reads an incognito note, and reads that stretch with her own model', async () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-rev-incog-'))
  dirs.push(d)
  const app = new App({ dataDir: d })
  app.db.setSetting('memory.model', { provider: 'fake-memoria', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-suyo', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = app.agents.list().find((a: any) => a.role === 'main') ?? mk('main', { role: 'main' })
  app.agents.update(faro.id, { provider: 'fake-suyo', model: 'm', reasoning: 'off' } as any)
  const inv = mk('research')
  const c = app.conversations.create(faro.id)
  // Written from an incognito chat of hers with the other agent.
  app.agentTasks.message({ from: inv.id, to: faro.id, type: 'inform', body: 'Lo que me contó en privado: la cita en la clínica es el martes.', tainted: false, incognito: true })
  app.runtime.send(c.id, { text: '¿Alguna novedad?', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id) && app.conversations.messages(c.id).some((m: any) => m.role === 'assistant' && m.content))
  const opener = app.conversations.messages(c.id).find((m: any) => m.role === 'user')!
  assert.match(opener.context ?? '', /clínica es el martes/, 'the turn did read it')
  for (let i = 0; i < 12; i++) {
    app.conversations.add(c.id, { role: 'user', content: `Otra cosa ${i}`, source: 'mac' })
    app.conversations.add(c.id, { role: 'assistant', content: `Respuesta ${i}`, source: 'agent' })
  }
  let read = ''
  let privately: boolean | undefined
  const reflection = app.reflection as any
  reflection.complete = async (agent: any, _system: string, user: string, _json: boolean, opts: any = {}) => {
    read = user
    privately = opts.privately
    return '- Resumen.'
  }
  // A later turn's compaction (no incognito word in that turn): privately = false.
  await app.reflection.compact(c.id, app.agents.get(faro.id), false)
  const usedModel = reflection.model(app.agents.get(faro.id), privately)
  app.db.close()
  assert.ok(read.includes('¿Alguna novedad?'), 'the compaction did fold that turn')
  assert.doesNotMatch(read, /clínica es el martes/)
  assert.equal(usedModel.provider, 'fake-suyo', 'her own model, as that turn')
})
