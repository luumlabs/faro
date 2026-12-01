// A turn of hers that fails for a reason other than its model (its history could not be read, a write failed): the
// failure is written in the thread, so a phone that was away and reads the thread again sees it — not only the live
// event it missed. A turn that already answered, or failed with its model's own words, gets nothing more.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')

PROVIDERS.push({
  id: 'fake-fallo', label: 'Fake', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat() {
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'Mañana tienes la llamada con Marta.' } }
  },
  async models() { return [{ id: 'm', tools: true, vision: false }] },
} as any)

const dirs: string[] = []
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function boot() {
  const d = mkdtempSync(join(tmpdir(), 'faro-fallo-'))
  dirs.push(d)
  const app = new App({ dataDir: d })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'fake-fallo', model: 'm', reasoning: 'off' } as any)
  return { app, main }
}

async function settle(app: any, id: string) {
  for (let i = 0; i < 400 && app.runtime.isRunning(id); i++) await sleep(5)
  assert.equal(app.runtime.isRunning(id), false)
}

test('her message that fails before its model answers leaves a line in the thread that says so', async () => {
  const { app, main } = boot()
  const c = app.conversations.create(main.id)
  const read = app.conversations.providerHistory.bind(app.conversations)
  let once = true
  ;(app.conversations as any).providerHistory = async (...a: any[]) => {
    if (once) {
      once = false
      throw new Error('history unreadable')
    }
    return (read as (...args: any[]) => any)(...a)
  }
  app.runtime.send(c.id, { text: '¿Qué tengo mañana?', source: 'iphone' })
  await settle(app, c.id)
  const thread = app.conversations.messages(c.id).map((m: any) => [m.role, m.source])
  assert.deepEqual(thread.at(-1), ['assistant', 'error'])
  assert.match(String(app.conversations.messages(c.id).at(-1)?.content), /No pude terminar esto.*«sigue»/)
  // «sigue» goes on normally.
  app.runtime.send(c.id, { text: 'sigue', source: 'iphone' })
  await settle(app, c.id)
  assert.equal(app.conversations.messages(c.id).at(-1)?.content, 'Mañana tienes la llamada con Marta.')
  app.db.close()
})

test('a turn that answered is never given a failure line afterwards', async () => {
  const { app, main } = boot()
  const c = app.conversations.create(main.id)
  app.runtime.send(c.id, { text: '¿Qué tengo mañana?', source: 'iphone' })
  await settle(app, c.id)
  assert.deepEqual(app.conversations.messages(c.id).filter((m: any) => m.role === 'assistant').map((m: any) => m.source), ['agent'])
  app.db.close()
})

test('a failure while she already wrote again names what failed, so it never reads as the answer to her newer words', async () => {
  const { app, main } = boot()
  const c = app.conversations.create(main.id)
  const read = app.conversations.providerHistory.bind(app.conversations)
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  let once = true
  ;(app.conversations as any).providerHistory = async (...a: any[]) => {
    if (once) {
      once = false
      await gate
      throw new Error('history unreadable')
    }
    return (read as (...args: any[]) => any)(...a)
  }
  app.runtime.send(c.id, { text: '¿Qué tengo mañana en la agenda?', source: 'iphone' })
  await sleep(40)
  app.runtime.send(c.id, { text: 'Y recuérdame comprar pan', source: 'iphone' })
  await sleep(40)
  release()
  await settle(app, c.id)
  const failure = app.conversations.messages(c.id).find((m: any) => m.source === 'error')
  assert.match(String(failure?.content), /No pude terminar lo de «¿Qué tengo mañana en la agenda\?»/)
  app.db.close()
})
