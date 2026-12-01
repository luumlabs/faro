import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * News on a subject that has an open question goes into the question's card and may make it ring again (second round of
 * the «avisos» audit, 23 Nov). She hates noise: a ring is counted in the conversation whose news made it ring, never in
 * the question's, and news that a turn of hers wrote after reading outside content rings a question again at most once
 * an hour, as it did before each of her tasks had a day's count of its own. What a clean turn sends is its own call, as
 * before. Every test runs on a clock it moves itself. People and subjects invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const V = await import('../src/services/vigia.ts')
const A = await import('../src/services/attention.ts')
const R = await import('../src/services/rhythm.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { askPerson } = await import('../src/tools/proactive.ts')
const { setLanguage } = await import('../src/i18n/index.ts')

import type { TestContext } from 'node:test'
import type { App as AppType } from '../src/app.ts'

PROVIDERS.push({
  id: 'fake-avisos-novedades',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(): AsyncGenerator<any> {
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'NADA' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const HOUR = 3_600_000
const tool = (name: string) => coreTools.find((t) => t.name === name)! as any

/** A fresh app on a clock only the test moves (today at `hour`), awake, her quiet hours 23:00–07:00, two a day. */
function setup(t: TestContext, hour = 12) {
  const at = new Date()
  at.setHours(hour, 0, 0, 0)
  t.mock.timers.enable({ apis: ['Date'], now: at.getTime() })
  setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-avisos-novedades-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-avisos-novedades', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:00' })
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, new Date()))
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  t.after(() => {
    t.mock.timers.reset()
    setLanguage('es')
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (over: Record<string, unknown> = {}) => ({ app, agent, conversationId: chat.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: false, background: false, ...over }) as any
  /** A pass of the vigía: Faro looking by itself. */
  const pass = (over: Record<string, unknown> = {}) => ctx({ conversationId: V.backgroundConversation(app, agent.id), background: true, pass: true, alone: 'vigia', ...over })
  /** The run of a routine or watch of hers, in the conversation of its own; by default it read outside content. */
  const routine = (title: string, tainted = true) => {
    const task = app.tasks.create({ agentId: agent.id, title, instructions: `${title}.`, schedule: { type: 'interval', minutes: 30 }, createdBy: 'user' })
    const conv = app.conversations.create(agent.id, 'task', title)
    app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', conv.id, task.id)
    return ctx({ conversationId: conv.id, background: true, alone: 'routine', tainted })
  }
  return { app, chat, ctx, pass, routine }
}

/** The question about Lucía's dinner, rung now. */
const dinner = (over: Record<string, unknown> = {}) => ({
  pregunta: '¿Le digo a Lucía que sí a la cena del viernes?',
  por_que: 'Te escribió para confirmar.',
  opciones: [{ etiqueta: 'Sí', entonces: 'Le confirmo la cena.' }, { etiqueta: 'No', entonces: 'Le digo que no puedes.' }],
  nivel: 'ahora',
  por_que_ahora: 'Lucía espera respuesta',
  asunto: 'cena-lucia',
  ...over,
})
/** News on that subject: whether it made the question ring again. */
const news = async (c: any, i: number) => {
  const r = await tool('notify_user').run({ title: `Lucía insiste ${i}`, body: 'Quiere saberlo hoy.', nivel: 'ahora', asunto: 'cena-lucia', por_que_ahora: 'Insiste' }, c)
  assert.match(r.content, /Hay una pregunta abierta sobre esto/)
  return /y la hice sonar/.test(r.content)
}
const reRings = async (c: () => any, times = 8) => {
  let n = 0
  for (let i = 1; i <= times; i++) if (await news(c(), i)) n++
  return n
}
/** A notice of its own on another subject from that conversation: whether it rang. */
const own = async (c: any, subject: string) => /^Aviso enviado/.test((await tool('notify_user').run({ title: `Aviso de ${subject}`, body: 'Leído fuera.', nivel: 'ahora', asunto: subject, por_que_ahora: 'Lo pediste' }, c)).content)
const cards = (app: AppType) => app.notifications.list().filter((n) => n.alert && n.kind === 'ask')

test('news a watch of hers read outside rings her chat’s question again once, and spends the watch’s day, not her chat’s', async (t) => {
  const { app, ctx, routine } = setup(t)
  assert.match((await askPerson.run(dinner() as any, ctx())).content, /enviada ya/)
  const watch = routine('Correo de Lucía')
  assert.equal(await reRings(() => watch), 1, 'eight news in a row ring it again once (before each task had its count: 1; then: 8)')
  assert.equal(cards(app).length, 2)
  // Her chat's own count was not touched: two notices of hers that read outside content still ring (she chose two a day).
  assert.equal(await own(ctx({ tainted: true }), 'paquete'), true)
  assert.equal(await own(ctx({ tainted: true }), 'farmacia'), true)
  assert.equal(await own(ctx({ tainted: true }), 'banco'), false, 'and the third of her chat is held by her chat’s count')
  // The watch spent one of its two on the ring its news made: one more of its own rings, then it is held.
  assert.equal(await own(watch, 'factura'), true)
  assert.equal(await own(watch, 'recibo'), false)
  assert.ok(app.notifications.list().every((n) => n.urgency !== 'high'))
  assert.equal(app.notifications.sentToday(), 0, 'none of it is Faro’s own count')
})

test('a question Faro asked by itself rings again once for a watch’s news, counted in the watch', async (t) => {
  const { app, pass, routine } = setup(t)
  assert.match((await askPerson.run(dinner() as any, pass())).content, /enviada ya/)
  const watch = routine('Correo de Lucía')
  assert.equal(await reRings(() => watch), 1)
  assert.equal(await own(watch, 'factura'), true)
  assert.equal(await own(watch, 'recibo'), false, 'its day (two) is spent: the ring of its news was one')
  assert.equal(app.notifications.sentToday(), 1, 'only the question Faro asked counts as its own')
})

test('news of the task that asked the question does not ring it again within the hour; an hour later it does, within its day', async (t) => {
  const { app, routine } = setup(t)
  const watch = routine('Correo de Lucía')
  assert.match((await askPerson.run(dinner() as any, watch)).content, /enviada ya/)
  assert.equal(await reRings(() => watch), 0, 'its own question rang a moment ago (before: 0; then: 1)')
  t.mock.timers.tick(HOUR + 60_000)
  assert.equal(await reRings(() => watch), 1)
  t.mock.timers.tick(HOUR + 60_000)
  assert.equal(await reRings(() => watch), 0, 'the question and one ring again: its day of two is spent')
  assert.equal(cards(app).length, 2)
})

test('two watches feeding one question: once an hour between them, each ring in the day of the watch that made it', async (t) => {
  const { app, ctx, routine } = setup(t)
  await askPerson.run(dinner() as any, ctx())
  const lucia = routine('Correo de Lucía')
  const leo = routine('Mensajes de Leo')
  let turn = 0
  assert.equal(await reRings(() => (turn++ % 2 ? leo : lucia)), 1)
  // The ring was Lucía's watch: Leo's has its two still, Lucía's has one.
  assert.equal(await own(leo, 'leo-1'), true)
  assert.equal(await own(leo, 'leo-2'), true)
  assert.equal(await own(lucia, 'lucia-1'), true)
  assert.equal(await own(lucia, 'lucia-2'), false)
  assert.equal(cards(app).length, 2)
})

test('news from her own chat after it read outside content rings her question again once an hour', async (t) => {
  const { ctx } = setup(t)
  await askPerson.run(dinner() as any, ctx())
  assert.equal(await reRings(() => ctx({ tainted: true })), 1, 'before: 1; then: 2')
  t.mock.timers.tick(HOUR + 60_000)
  assert.equal(await reRings(() => ctx({ tainted: true })), 1)
  t.mock.timers.tick(HOUR + 60_000)
  assert.equal(await reRings(() => ctx({ tainted: true })), 0, 'her chat’s day of two is spent')
})

test('over a morning, a watch sending news every hour rings the question as before: once an hour, within its day', async (t) => {
  const { ctx, routine } = setup(t, 8)
  await askPerson.run(dinner() as any, ctx())
  const watch = routine('Correo de Lucía')
  const perHour: number[] = []
  for (let h = 0; h < 5; h++) {
    perHour.push(await reRings(() => watch))
    t.mock.timers.tick(HOUR + 60_000)
  }
  assert.deepEqual(perHour, [1, 1, 0, 0, 0], 'before: [1, 1, 0, 0, 0]; then: eight every hour')
})

test('what a clean turn sends is its own call, as before: an untainted routine of hers and Faro’s clean pass ring at every news', async (t) => {
  const { ctx, pass, routine } = setup(t)
  await askPerson.run(dinner() as any, ctx())
  assert.equal(await reRings(() => routine('Recordatorio de la cena', false), 4), 4)
  assert.equal(await reRings(() => pass(), 4), 4)
  // A pass that read outside content is Faro's own initiative: one an hour, whatever rang (unchanged).
  assert.equal(await reRings(() => pass({ tainted: true }), 4), 0)
})

test('clean news of hers that rings a question a watch asked after reading outside content spends no day’s count: not the sender’s, not the watch’s', async (t) => {
  const { app, ctx, routine } = setup(t)
  const watch = routine('Correo de Lucía')
  assert.match((await askPerson.run(dinner() as any, watch)).content, /enviada ya/)
  // An untainted routine of hers sends news on it: each rings, as what a clean turn sends always did.
  const reminder = routine('Recordatorio de la cena', false)
  assert.equal(await reRings(() => reminder, 3), 3)
  // Those rings were the routine's own call: when it later reads outside content, its two of the day are whole.
  assert.equal(await own({ ...reminder, tainted: true }, 'r1'), true)
  assert.equal(await own({ ...reminder, tainted: true }, 'r2'), true)
  assert.equal(await own({ ...reminder, tainted: true }, 'r3'), false)
  // Nor were they the watch's: its question was one of its two, its own notice the other.
  assert.equal(await own(watch, 'w1'), true)
  assert.equal(await own(watch, 'w2'), false)
})

test('clean news from her chat rings the watch’s question freely and leaves her chat’s count for what her chat reads outside', async (t) => {
  const { ctx, routine } = setup(t)
  const watch = routine('Correo de Lucía')
  await askPerson.run(dinner() as any, watch)
  assert.equal(await reRings(() => ctx(), 3), 3)
  assert.equal(await own(ctx({ tainted: true }), 'paquete'), true)
  assert.equal(await own(ctx({ tainted: true }), 'farmacia'), true)
  assert.equal(await own(ctx({ tainted: true }), 'banco'), false)
  assert.equal(await own(watch, 'factura'), true)
  assert.equal(await own(watch, 'recibo'), false)
})

test('a ring clean news made counts in the question’s hour, whoever sent it: a watch’s news ten minutes later does not ring the card again', async (t) => {
  const { ctx, routine } = setup(t)
  await askPerson.run(dinner() as any, ctx())
  const watch = routine('Correo de Lucía')
  // The watch's news rings her question once (its words now carry what the watch read)…
  assert.equal(await reRings(() => watch, 2), 1)
  t.mock.timers.tick(HOUR + 60_000)
  // …an hour later her clean chat's news rings it, and the watch's news ten minutes after that does not (as 8e89bb6e)…
  assert.equal(await news(ctx(), 9), true)
  t.mock.timers.tick(10 * 60_000)
  assert.equal(await reRings(() => watch, 3), 0)
  // …until the hour of that ring has passed: then once, within the watch's day (its second of two).
  t.mock.timers.tick(HOUR)
  assert.equal(await reRings(() => watch, 3), 1)
})

test('the question a watch asked, rung by her clean reminder or her clean chat, is not rung again minutes later by the watch’s news', async (t) => {
  for (const [first, gap] of [['reminder', 5], ['chat', 2]] as const) {
    await t.test(`${first}, ${gap} minutes apart`, async (t) => {
      const { app, ctx, routine } = setup(t)
      const watch = routine('Correo de Lucía')
      assert.match((await askPerson.run(dinner({ nivel: 'resumen' }) as any, watch)).content, /guardada para su próximo resumen/)
      // Clean news is its own call: it rings the card, and spends no one's day…
      assert.equal(await news(first === 'chat' ? ctx() : routine('Recordatorio de la cena', false), 1), true)
      // …but the card rang: the watch's news minutes later adds to it without ringing it again (8e89bb6e held it too).
      t.mock.timers.tick(gap * 60_000)
      assert.equal(await news(watch, 2), false)
      assert.equal(cards(app).length, 1)
      // The watch's day is whole for its own notices: the held news spent nothing.
      assert.equal(await own(watch, 'factura'), true)
      assert.equal(await own(watch, 'recibo'), true)
    })
  }
})

test('per question and per task, not per hour of everything: a watch that rang a notice of its own may still ring her question for its news', async (t) => {
  // Before each task had a count of its own, any ring a turn of hers that read outside content made held all of them
  // for an hour; now that hour is the question's and the count is the task's (disclosed in the second round's report).
  const { ctx, routine } = setup(t)
  await askPerson.run(dinner() as any, ctx())
  const watch = routine('Correo de Lucía')
  assert.equal(await own(watch, 'factura'), true)
  assert.equal(await reRings(() => watch, 4), 1, 'before: 0')
  assert.equal(await own(watch, 'recibo'), false, 'its two of the day are spent')
})

test('a question that read outside content from a pass does not hold her watch’s first news (only what her tasks read counts for the hour)', async (t) => {
  const { pass, routine } = setup(t)
  await askPerson.run(dinner() as any, pass({ tainted: true }))
  assert.equal(await reRings(() => routine('Correo de Lucía')), 1)
})

test('a waiting question that takes news from a watch whose day is spent waits for «Lo que te esperaba»; her chat’s count stays hers', async (t) => {
  const { app, ctx, routine } = setup(t)
  const watch = routine('Correo de Lucía')
  assert.equal(await own(watch, 'factura'), true)
  assert.equal(await own(watch, 'recibo'), true)
  const asked = await askPerson.run(dinner({ nivel: 'resumen' }) as any, ctx())
  assert.match(asked.content, /guardada para su próximo resumen/)
  assert.equal(await news(watch, 1), false, 'the watch’s day is spent')
  // Nothing rings it later on the count of the chat where it was asked: it was the watch's news that wanted to ring.
  assert.deepEqual(A.redeliverHeld(app).rang, [])
  t.mock.timers.tick(30 * 60_000)
  assert.deepEqual(A.redeliverHeld(app).rang, [])
  assert.equal(await own(ctx({ tainted: true }), 'paquete'), true)
  assert.equal(await own(ctx({ tainted: true }), 'farmacia'), true)
  // It is not lost: once she is back, or by the net three hours later, the catch-up carries it, as the watch's own held notices.
  t.mock.timers.tick(3 * HOUR)
  const caught = A.redeliverHeld(app)
  assert.deepEqual(caught.rang, [])
  assert.ok(caught.digest, 'a catch-up went out')
  assert.ok(caught.digest!.items?.some((x) => x.kind === 'ask' && x.id === asked.content.match(/ask_[a-z0-9]+/)?.[0]), 'and it carries the question')
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'carried once, it waits there')
})

test('a question held because its news came with the watch’s day spent is looked at again on the next beat once that watch has room: it rings, in the watch’s day', async (t) => {
  const { app, pass, routine } = setup(t)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const watch = routine('Correo de Lucía')
  assert.equal(await own(watch, 'factura'), true)
  assert.match((await askPerson.run(dinner({ nivel: 'resumen' }) as any, pass())).content, /guardada para su próximo resumen/)
  assert.equal(await news(watch, 1), false, 'the watch’s day (one) is spent')
  t.mock.timers.tick(65 * 60_000)
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'while the watch has no room, no beat rings it')
  // She raises her count: the watch has room again, and the next beat rings the question its news wanted to ring.
  app.db.setSetting('attention.maxAlertsPerDay', 3)
  const beat = A.redeliverHeld(app)
  assert.equal(beat.rang.length, 1)
  assert.equal(beat.digest, null)
  assert.equal(cards(app).length, 1)
  // That ring was the watch's: of its three, one is left for a notice of its own.
  assert.equal(await own(watch, 'recibo'), true)
  assert.equal(await own(watch, 'pedido'), false)
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'rung once, it does not ring again')
})

test('a question held for a watch’s spent day is not rung by another conversation’s room, nor once the catch-up carried it', async (t) => {
  const { app, ctx, pass, routine } = setup(t)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const watch = routine('Correo de Lucía')
  const other = routine('Mensajes de Leo')
  assert.equal(await own(watch, 'factura'), true)
  await askPerson.run(dinner({ nivel: 'resumen' }) as any, pass())
  assert.equal(await news(watch, 1), false)
  // Leo's watch and her chat have room: neither is the one whose news wanted to ring.
  t.mock.timers.tick(30 * 60_000)
  assert.deepEqual(A.redeliverHeld(app).rang, [])
  assert.equal(await own(other, 'leo'), true)
  assert.equal(await own(ctx({ tainted: true }), 'paquete'), true)
  // The net carries it in «Lo que te esperaba»; carried, it is not rung any more, also once the watch has room.
  t.mock.timers.tick(3 * HOUR)
  assert.ok(A.redeliverHeld(app).digest)
  app.db.setSetting('attention.maxAlertsPerDay', 3)
  assert.deepEqual(A.redeliverHeld(app).rang, [])
  assert.equal(cards(app).length, 0)
})
