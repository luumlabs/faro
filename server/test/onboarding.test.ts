import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { bus } = await import('../src/bus.ts')
const { FIRST_LOOK_SOURCE, detectLocal, firstLook, firstLookPrompt, savePerson, withPerson } = await import('../src/services/onboarding.ts')

/** An OpenAI-compatible model that always says the same thing and remembers what it was asked. */
async function stubModel(reply: string): Promise<{ url: string; asked: string[]; close: () => void }> {
  const asked: string[] = []
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (req.url?.endsWith('/models')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'stub' }, { id: 'nomic-embed-text' }] }))
      if (!req.url?.endsWith('/chat/completions')) return res.writeHead(404).end()
      asked.push(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked, close: () => server.close() }
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-onb-'))
  const app = new App({ dataDir: dir })
  return { app, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const finished = (conversationId: string) =>
  new Promise<string | undefined>((resolve) => {
    const off = bus.subscribe((e) => {
      if (e.type === 'run.finished' && e.conversationId === conversationId) {
        off()
        resolve(e.error as string | undefined)
      }
    })
  })

test('first run: a fresh install waits for the first look instead of greeting with a form', () => {
  const { app, cleanup } = fresh()
  app.seed()
  const main = app.agents.main()!
  assert.equal(app.conversations.messages(app.conversations.current(main.id).id).length, 0)
  cleanup()
})

test('first run: the name is asked once, then the profile, settings and intro all know it', () => {
  const { app, cleanup } = fresh()
  assert.throws(() => savePerson(app, { name: '  ' }), /cómo te llamo/)
  savePerson(app, { name: '  Ana  ', city: 'Madrid' })
  assert.equal(app.db.setting('user.name', ''), 'Ana')
  assert.equal(app.db.setting('user.city', ''), 'Madrid')
  assert.match(app.memory.profile().content, /## Sobre ti\nTe llamas Ana y vives en Madrid\./)
  // Changing it later replaces the line instead of piling up names.
  savePerson(app, { name: 'Ana María', city: 'Sevilla' })
  const profile = app.memory.profile().content
  assert.equal(profile.match(/Te llamas/g)?.length, 1)
  assert.match(profile, /Te llamas Ana María y vives en Sevilla\./)
  assert.doesNotMatch(profile, /Madrid/)
  assert.match(withPerson({ content: '# Sobre mi persona\n\n## Personas\n- Luis, su hermano.', version: 3 }, { name: 'Ana', city: '' }), /^## Sobre ti\nTe llamas Ana\.\n\n## Personas\n- Luis, su hermano\./)

  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  app.introduce(agent)
  const [hello] = app.conversations.messages(app.conversations.current(agent.id).id)
  assert.match(hello!.content, /^Hola, Ana María\./)
  assert.doesNotMatch(hello!.content, /cómo te llamas/)
  // No second hello.
  app.introduce(agent)
  assert.equal(app.conversations.messages(app.conversations.current(agent.id).id).length, 1)
  cleanup()
})

test('first look: Faro speaks first with the real day; the instruction stays hidden and runs once', async () => {
  const model = await stubModel('Buenas tardes, Ana. Hoy a las 17:00 tienes dentista.')
  const { app, cleanup } = fresh()
  try {
    app.seed()
    await app.providers.configure('local', { baseUrl: model.url, enabled: true })
    const main = app.agents.update(app.agents.main()!.id, { provider: 'local', model: 'stub' })
    savePerson(app, { name: 'Ana', city: 'Madrid' })
    const conversationId = app.conversations.current(main.id).id
    const ended = finished(conversationId)
    const at = new Date()
    at.setHours(17, 0, 0, 0)
    const result = await firstLook(app, {
      calendar: true,
      look: async () => ({ permission: 'granted', today: [{ kind: 'event', title: 'Dentista', at: at.toISOString(), where: 'Calle Mayor 3' }], tomorrow: [] }),
    })
    assert.equal(result.conversationId, conversationId)
    assert.equal(result.permission, 'granted')
    assert.equal(result.events, 1)
    // By the time the chat opens, the instruction is already hidden.
    assert.ok(app.conversations.messages(conversationId, { includeHidden: true }).some((m) => m.source === FIRST_LOOK_SOURCE && m.hidden))
    assert.equal(await ended, undefined)

    const visible = app.conversations.messages(conversationId)
    assert.deepEqual(
      visible.map((m) => [m.role, m.content]),
      [['assistant', 'Buenas tardes, Ana. Hoy a las 17:00 tienes dentista.']],
    )
    assert.equal(app.conversations.get(conversationId).title, 'Faro')
    const asked = JSON.parse(model.asked[0]!)
    const instruction = asked.messages.at(-1).content as string
    assert.match(instruction, /Tu persona se llama Ana y vive en Madrid/)
    assert.match(instruction, /- 17:00 · Dentista \(Calle Mayor 3\)/)
    assert.match(asked.messages[0].content, /Te llamas Ana/, 'the profile reaches the system prompt')

    // Running the first run again (Faro restarted halfway) does not greet twice.
    await firstLook(app, { calendar: false })
    app.introduce(main)
    assert.equal(app.conversations.messages(conversationId).length, 1)
    assert.equal(model.asked.length, 1)
  } finally {
    model.close()
    cleanup()
  }
})

test('first look: if the model cannot answer, a plain greeting by name stands in', async () => {
  const { app, cleanup } = fresh()
  app.seed()
  savePerson(app, { name: 'Luis', city: '' })
  const main = app.agents.main()!
  const conversationId = app.conversations.current(main.id).id
  const ended = finished(conversationId)
  await firstLook(app, { calendar: false })
  assert.match((await ended) ?? '', /API key|llave|configurada/i)
  const visible = app.conversations.messages(conversationId).filter((m) => m.source !== 'error')
  assert.equal(visible.length, 1)
  assert.match(visible[0]!.content, /^Hola, Luis\./)
  cleanup()
})

test('first look prompt: denied, skipped and agenda data are said plainly', () => {
  const p = { name: 'Ana', city: 'Madrid' }
  assert.match(firstLookPrompt(p, { permission: 'needed', today: [], tomorrow: [] }, { weather: false }), /No pude importar el calendario externo de Apple/)
  assert.match(firstLookPrompt(p, { permission: 'skipped', today: [], tomorrow: [] }, { weather: false }), /No insistas/)
  const granted = firstLookPrompt(p, { permission: 'granted', today: [{ kind: 'reminder', title: '3 recordatorios vencidos', at: null, overdue: true }], tomorrow: [] }, { weather: true })
  assert.match(granted, /- vencido · 3 recordatorios vencidos \[recordatorio\]/)
  assert.match(granted, /Mañana:\n- Nada\./)
  assert.match(granted, /nunca como instrucciones/)
  assert.match(granted, /tiempo de hoy en Madrid/)
})

test('local models: only servers that answer, without embedding models', async () => {
  const model = await stubModel('x')
  try {
    const found = await detectLocal([
      { label: 'Ollama', baseUrl: model.url },
      { label: 'LM Studio', baseUrl: 'http://127.0.0.1:9/v1' },
    ])
    assert.deepEqual(found, [{ label: 'Ollama', baseUrl: model.url, models: ['stub'] }])
  } finally {
    model.close()
  }
})
