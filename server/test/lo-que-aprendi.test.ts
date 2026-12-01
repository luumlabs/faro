import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Asked for: when the Bitácora says Faro learned something about you, resting the pointer on it or touching it
 * shows a bubble with what it learned, and a small «talk about this» button under it.
 *   - a line of «Aprendí…» names the reflections it stands for (`parts`), and `learnedIn` says what they learned, in
 *     the words it is kept in;
 *   - a reflection names the memories it added or changed; one written down before it did is read by its
 *     conversation and its moment;
 *   - only what is still kept is said: what she had forgotten, or a newer memory replaced, is not said again;
 *   - what comes from a device is an id of a reflection, nothing else: ids that are not one say nothing.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { doneForYou, learnedIn, todayView } = await import('../src/services/today.ts')

import type { App as AppT } from '../src/app.ts'

const closers: (() => void)[] = []
after(() => closers.forEach((close) => close()))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-aprendi-'))
  const app = new App({ dataDir: dir }) as AppT
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'openai', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  const learn = (content: string) => app.memory.remember({ content, kind: 'preference', origin: 'stated', source: `reflection:${chat.id}` })
  closers.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent, chat, learn }
}

test('the line of the Bitácora names its reflections, and what they learned is said in the words it is kept in', async () => {
  const { app, agent, chat, learn } = setup()
  const a = learn('Prefiere las respuestas cortas y sin emojis.')
  const b = learn('Quiere que se verifique el producto antes de hablar en su nombre.')
  const first = app.activity.add(agent.id, 'memory', 'Faro reflexionó: 1 recuerdo', { conversationId: chat.id, learned: 1, ids: [a.id] })
  const second = app.activity.add(agent.id, 'memory', 'Faro reflexionó: 1 recuerdo', { conversationId: chat.id, learned: 1, ids: [b.id] })

  const today = await todayView(app)
  assert.equal(today.done[0]!.text, 'Aprendí 2 cosas sobre ti')
  assert.deepEqual(today.done[0]!.parts, [second.id, first.id])

  const said = learnedIn(app, today.done[0]!.parts!)
  assert.deepEqual(said.items.map((i) => i.text).sort(), ['Prefiere las respuestas cortas y sin emojis.', 'Quiere que se verifique el producto antes de hablar en su nombre.'])
  assert.equal(said.more, 0)
  // One reflection alone (the note that comes while she is in Faro) says only its own.
  assert.deepEqual(learnedIn(app, [first.id]).items.map((i) => i.text), ['Prefiere las respuestas cortas y sin emojis.'])
  // A line that is not about learning has no parts.
  assert.equal(doneForYou([{ id: 'x', agentId: agent.id, kind: 'task', title: 'Hizo «Algo»', detail: {}, createdAt: new Date().toISOString() }])[0]!.parts, undefined)
})

test('only what is still kept is said, and an id that is not a reflection says nothing', () => {
  const { app, agent, chat, learn } = setup()
  const kept = learn('Vive en Valencia.')
  const gone = learn('Le gusta el té verde por las mañanas.')
  const task = app.activity.add(agent.id, 'task', 'Hizo «Algo»', { conversationId: chat.id, ids: [kept.id] })
  const reflection = app.activity.add(agent.id, 'memory', 'Faro reflexionó: 2 recuerdos', { conversationId: chat.id, learned: 2, ids: [kept.id, gone.id, 'mem_que_no_existe'] })
  app.memory.forget(gone.id)

  assert.deepEqual(learnedIn(app, [reflection.id]).items.map((i) => i.text), ['Vive en Valencia.'])
  assert.deepEqual(learnedIn(app, [task.id, 'act_nada', "x' OR 1=1 --"]), { items: [], more: 0 })
  assert.deepEqual(learnedIn(app, []), { items: [], more: 0 })
})

test('a reflection written down before it named its memories is read by its conversation and its moment', () => {
  const { app, agent, chat, learn } = setup()
  const other = app.conversations.create(agent.id)
  const mine = learn('Tiene cita en el dentista el martes a las 10:00.')
  app.memory.remember({ content: 'Algo de otra conversación.', kind: 'fact', origin: 'stated', source: `reflection:${other.id}` })
  const old = app.activity.add(agent.id, 'memory', 'Faro reflexionó: 1 recuerdo', { conversationId: chat.id, learned: 1 })
  assert.deepEqual(learnedIn(app, [old.id]).items, [{ id: mine.id, text: 'Tiene cita en el dentista el martes a las 10:00.' }])
  // What was learned there long before that reflection is not its own.
  app.db.run('UPDATE memories SET updated_at = ? WHERE id = ?', new Date(Date.now() - 3_600_000).toISOString(), mine.id)
  assert.deepEqual(learnedIn(app, [old.id]).items, [])
  // A reflection that only moved a follow-up learned nothing to show.
  const followup = app.activity.add(agent.id, 'memory', 'Faro reflexionó: 1 seguimiento sugerido', { conversationId: chat.id, learned: 0, suggested: 1 })
  assert.deepEqual(learnedIn(app, [followup.id]).items, [])
})

test('many things learned are shown a few at a time, and a rewritten profile is given when nothing else was learned', () => {
  const { app, agent, chat, learn } = setup()
  const ids = Array.from({ length: 15 }, (_, i) => learn(`Cosa número ${i + 1} que conviene recordar de ella.`).id)
  const big = app.activity.add(agent.id, 'memory', 'Faro reflexionó: 15 recuerdos', { conversationId: chat.id, learned: 15, ids })
  const said = learnedIn(app, [big.id])
  assert.equal(said.items.length, 12)
  assert.equal(said.more, 3)

  app.memory.setProfile('## Sobre ti\nVives en Valencia.\nTrabajas de enfermera.')
  const rewrote = app.activity.add(null, 'memory', 'Faro ordenó su memoria: reescribió tu perfil', { archived: [], merged: [], profile: true, notes: 0 })
  const profile = learnedIn(app, [rewrote.id])
  assert.deepEqual(profile.items, [])
  assert.match(profile.profile ?? '', /Vives en Valencia\.\nTrabajas de enfermera/)
  // With something learned beside it, the things learned are what is shown.
  assert.equal(learnedIn(app, [rewrote.id, big.id]).profile, undefined)
})

test('a reflection names the memories it added or changed', () => {
  const reflect = readFileSync(new URL('../src/memory/reflect.ts', import.meta.url), 'utf8')
  assert.match(reflect, /learned \+= applied\.n\n      learnedIds\.push\(\.\.\.applied\.ids\)/)
  assert.match(reflect, /\.\.\.\(learnedIds\.length \? \{ ids: \[\.\.\.new Set\(learnedIds\)\]\.slice\(0, 40\) \} : \{\}\)/)
})

test('the page can ask for what a reflection learned: the route answers learnedIn for the ids it is given, and nothing for ids that are not one', async () => {
  const { Auth } = await import('../src/api/auth.ts')
  const { createApi } = await import('../src/api/http.ts')
  const { createServer } = await import('node:http')
  const { app, agent, chat, learn } = setup()
  const ADMIN = 'a'.repeat(32)
  const handle = createApi(app, new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  closers.push(() => { server.closeAllConnections(); server.close() })
  const ask = async (ids: string) => (await fetch(`http://127.0.0.1:${port}/api/today/learned?ids=${encodeURIComponent(ids)}`, { headers: { authorization: `Bearer ${ADMIN}` } })).json() as Promise<{ items: { text?: string; content?: string }[] }>
  const a = learn('Prefiere las respuestas cortas y sin emojis.')
  const reflection = app.activity.add(agent.id, 'memory', 'Faro reflexionó: 1 recuerdo', { conversationId: chat.id, learned: 1, ids: [a.id] })
  assert.deepEqual(await ask(reflection.id), JSON.parse(JSON.stringify(learnedIn(app, [reflection.id]))))
  assert.equal((await ask(reflection.id)).items.length, 1)
  assert.deepEqual((await ask('no-es-una-reflexion,otro')).items, [])
})
