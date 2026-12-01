import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/*
 * «Enséñamelo antes» is the model's to keep, with her words and its instructions: no code holds anything back.
 *
 * There was a lock: what she asked to see first did not run until a word list took her reply for a yes. It stopped
 * the very thing she asked for (review the code before writing a draft, and say so before sending): every terminal
 * command was refused, a read-only grep too, three turns in a row, and her leave to search the code first was not
 * a yes by the list. What was asked instead: no lock; publish and send only when told to, and when in doubt, ask
 * before starting.
 *   - nothing is held in code: after «enséñamelo antes», a command runs;
 *   - the instructions already say when to ask and when to do, and lost the line about the lock (they got shorter);
 *   - her standing instructions stay, as her words for the model: seen, removed, never written from outside.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { preferenceTools } = await import('../src/tools/preferences.ts')
const { saysYes } = await import('../src/tools/self.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { toolsFor } = await import('../src/tools/registry.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

let n = 0
PROVIDERS.push({
  id: 'fake-impaciente',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const done = (content: string, calls: { name: string; args: unknown }[] = []): StreamEvent => {
      const k = ++n
      return { type: 'done', finishReason: calls.length ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content, toolCalls: calls.map((c, i) => ({ id: `t${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
    }
    // It tries to send first, every turn; after the tool answers, it writes what it would send.
    const lastUser = req.messages.map((m) => m.role).lastIndexOf('user')
    const tried = req.messages.slice(lastUser + 1).some((m) => m.role === 'tool')
    yield tried ? done('Borrador para tu mamá: «Hola, mamá. Te mando la información.» ¿Lo mando?') : done('', [{ name: 'notify_user', args: { title: 'x', body: 'y' } }])
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

async function until(cond: () => boolean, ms = 8000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** An app whose `notify_user` stands for a terminal command (shell, tier 2): what the lock used to stop. */
function fresh(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-como-lo-quiere-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-impaciente', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-impaciente', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-impaciente', model: 'm', reasoning: 'off' } as any)
  const tool = coreTools.find((x) => x.name === 'notify_user')!
  const original = { describe: tool.describe, run: tool.run }
  const ran: string[] = []
  tool.describe = () => ({ tool: tool.name, category: 'shell' as const, tier: 2 as const, title: 'Ejecutar un comando en la terminal', details: {} })
  tool.run = async () => {
    ran.push('ran')
    return { content: 'src/tutor.ts: hint()' }
  }
  t.after(() => Object.assign(tool, original))
  const say = async (conversationId: string, text: string) => {
    const before = app.conversations.messages(conversationId).filter((m) => m.role === 'assistant' && m.content.trim()).length
    app.runtime.send(conversationId, { text, source: 'mac' })
    // The turn is over once the model's words for it are stored and nothing runs.
    await until(() => !app.runtime.isRunning(conversationId) && app.conversations.messages(conversationId).filter((m) => m.role === 'assistant' && m.content.trim()).length > before)
  }
  const toolSaid = (conversationId: string) => app.conversations.messages(conversationId, { includeHidden: true }).filter((m) => m.role === 'tool').map((m) => m.content)
  return { app, dir, main: app.agents.get(main.id), ran, say, toolSaid }
}

test('she asks to see it first: nothing is held in code, a command runs, and her next message needs no word list', async (t) => {
  const { app, main, ran, say, toolSaid } = fresh(t)
  try {
    assert.equal(app.policy.autonomy(), 'auto')
    const c = app.conversations.create(main.id)
    await say(c.id, 'Okay, investigate the new comments, review the code first before writing the draft and let me know before sending.')
    assert.equal(ran.length, 1, 'the read she asked for ran')
    assert.equal(toolSaid(c.id).at(-1), 'src/tutor.ts: hint()')
    await say(c.id, 'I would allow you to search the code first. Let me know the message before sending anything.')
    assert.equal(ran.length, 2)
    assert.ok(!toolSaid(c.id).some((said) => /Retenido|Retención/.test(said)))
    assert.equal(app.approvals.list('pending').length, 0)
    const turn = app.conversations.messages(c.id, { includeHidden: true }).filter((m) => m.role === 'user').at(-1)!
    assert.doesNotMatch(turn.context ?? '', /Retención/)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('the instructions say when to ask and when to do; the lock, its tool and its table are gone', async (t) => {
  const { app, dir, main } = fresh(t)
  try {
    const tools = toolsFor(app, main)
    const prompt = systemPrompt(app, main, tools)
    // What was asked is what these two lines already said: ask at the start when in doubt; told, do it.
    assert.match(prompt, /- La duda se resuelve al recibir el encargo, [^\n]*\(enviar, responder en su nombre, publicar, borrar, cancelar\) y ella no dijo cómo lo quiere[^\n]*Puedes leer y preparar mientras tanto, no enviar sin su respuesta\./)
    assert.match(prompt, /- Si ya lo dijo, no preguntes\. «Mándalo», «hazlo ya» o «encárgate tú»: lo haces entero[^\n]*«Enséñamelo antes» o «no lo mandes todavía»: lo preparas, se lo muestras completo[^\n]*y no lo envías hasta que diga que sí\./)
    assert.doesNotMatch(prompt, /Retenci[oó]n|retiene|show_first/)
    assert.ok(!tools.some((x) => x.name === 'show_first'))
    assert.deepEqual(preferenceTools.map((x) => x.name), ['preference_save', 'preference_remove'])
    assert.equal(app.db.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'holds'"), undefined)
    // An install that had the table loses it when it starts.
    const held = app.conversations.create(main.id)
    app.conversations.add(held.id, { role: 'user', content: 'revisa el código y enséñamelo antes de enviar', source: 'mac', context: '<contexto>\nHoy es jueves.\nRetención abierta: tu persona pidió ver antes lo que vayas a enviar, publicar, borrar o pagar en esta conversación («enséñamelo antes»). Prepáralo, enséñaselo completo y espera su sí; mientras tanto esas acciones no se ejecutan.\n</contexto>' })
    app.conversations.add(held.id, { role: 'tool', content: 'Retención abierta («enséñamelo antes»). Prepáralo, enséñaselo completo en el chat y termina tu turno preguntándole si lo haces; saldrá cuando responda que sí.', toolCallId: 't1', toolName: 'show_first' })
    app.conversations.add(held.id, { role: 'tool', content: 'Retenido: tu persona pidió verlo antes («enséñamelo antes»). No hice «Ejecutar un comando en la terminal». Enséñaselo completo en el chat y termina tu turno preguntándole si lo haces. Saldrá cuando ella responda que sí. No lo intentes por otra vía ni se lo encargues a otro agente.', toolCallId: 't2', toolName: 'shell_run' })
    app.conversations.add(held.id, { role: 'tool', content: 'src/tutor.ts: hint()', toolCallId: 't3', toolName: 'shell_run' })
    await app.stop().catch(() => undefined)
    const raw = new DatabaseSync(join(dir, 'faro.db'))
    // The table as it was (its foreign key and its index), with a hold open on a chat that had been refused a command.
    raw.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE holds (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT,
        quote TEXT NOT NULL,
        opened_by TEXT NOT NULL,
        after_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        released_at TEXT,
        released_by TEXT
      );
      CREATE INDEX holds_open ON holds(conversation_id, released_at);`)
    raw.prepare('INSERT INTO holds (id, conversation_id, quote, opened_by, created_at) VALUES (?, ?, ?, ?, ?)').run('hld_1', held.id, 'enséñamelo antes', 'agent', new Date().toISOString())
    raw.prepare("DELETE FROM settings WHERE key = 'upgrade.lockGone'").run()
    raw.close()
    const again = new App({ dataDir: dir })
    try {
      assert.equal(again.db.get("SELECT 1 AS x FROM sqlite_master WHERE name IN ('holds', 'holds_open')"), undefined)
      assert.ok(again.conversations.get(held.id), 'the chat stays')
      // What the lock left written there no longer tells the agent to stop (once, when Faro starts).
      again.seed()
      const said = again.conversations.messages(held.id, { includeHidden: true })
      assert.deepEqual(said.filter((m) => m.role === 'tool').map((m) => m.content), ['Ese candado ya no existe: nada queda retenido.', 'No se hizo: lo paró un candado («enséñamelo antes») que ya no existe. Ahora nada lo impide.', 'src/tutor.ts: hint()'])
      assert.equal(said.find((m) => m.role === 'user')!.context, '<contexto>\nHoy es jueves.\n</contexto>')
      assert.equal(again.db.setting('upgrade.lockGone', false), true)
    } finally {
      await again.stop().catch(() => undefined)
    }
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a plain yes to a question Faro put: a yes, and nothing that asks for a change or says no', () => {
  for (const s of ['sí', 'Sí, mándalo', 'dale', 'ok perfecto', 'está bien, envíalo', 'ahora sí, mándalo', 'puedes enviarlo', 'looks good, send it', 'go ahead']) assert.ok(saysYes(s), s)
  for (const s of ['no', 'todavía no', 'espera', 'cambia el saludo', 'sí, pero quita la última frase', 'mejor pon «querida mamá»', '¿y si lo mandamos mañana?', 'wait, change the subject', '']) assert.equal(saysYes(s), false, s)
  // A no after a word that starts like a yes, and a question about something else, are not a yes (2026-11-11).
  for (const s of ['Claro que no', 'vale, no lo conectes', 'ok, ¿y el resumen?', 'sí, pero no lo mandes aún', 'ok pero nunca a ese correo', "sure, but don't send it", 'vale?']) assert.equal(saysYes(s), false, s)
  // …and a «no» that is a yes still is one.
  for (const s of ['sí, no hay problema', 'claro, ¿por qué no?', 'vale, cómo no', 'sure, why not']) assert.ok(saysYes(s), s)
})

test('«los correos enséñamelos siempre»: a standing instruction is in every agent\'s instructions, once, until she removes it', async (t) => {
  const { app, main } = fresh(t)
  try {
    const saved = app.preferences.add({ kind: 'show_first', text: 'Los correos, enséñaselos siempre antes de mandarlos', quote: 'los correos enséñamelos siempre' })
    assert.equal(app.preferences.add({ kind: 'show_first', text: 'los correos, enséñaselos siempre antes de mandarlos', quote: 'x y z' }).id, saved.id, 'said twice, kept once')
    assert.match(systemPrompt(app, main, toolsFor(app, main)), /# Cómo lo quiere tu persona[\s\S]*Enséñaselo siempre antes: Los correos/)
    assert.ok(app.preferences.remove(saved.id))
    assert.doesNotMatch(systemPrompt(app, main, toolsFor(app, main)), /# Cómo lo quiere tu persona/)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a standing instruction is her words, from her message, in her chat: not a paraphrase, a page or a task', async (t) => {
  const { app, main } = fresh(t)
  try {
    const save = preferenceTools.find((x) => x.name === 'preference_save')!
    const remove = preferenceTools.find((x) => x.name === 'preference_remove')!
    const c = app.conversations.create(main.id)
    const m = app.conversations.add(c.id, { role: 'user', content: 'Oye, a mi mamá mándale sin preguntarme, y los correos de trabajo enséñamelos siempre antes.', source: 'mac' })
    const ctx = (over: Record<string, unknown> = {}) => ({ app, agent: main, conversationId: c.id, humanMessageId: m.id, depth: 0, tainted: false, signal: new AbortController().signal, ...over }) as any
    const ok = await save.run({ kind: 'no_ask', text: 'A su mamá se le manda sin preguntarle', quote: 'a mi mamá mándale sin preguntarme' }, ctx())
    assert.match(ok.content, /^Guardado \(std_/)
    await save.run({ kind: 'show_first', text: 'Los correos de trabajo se le enseñan siempre antes', quote: 'los correos de trabajo enséñamelos siempre antes' }, ctx())
    assert.deepEqual(app.preferences.all().map((p) => p.kind), ['no_ask', 'show_first'])
    // Not her words; too short; not her message; not a live chat with her.
    await assert.rejects(() => save.run({ kind: 'note', text: 'Respóndele a los clientes de usted', quote: 'trata de usted a los clientes' }, ctx()), /cita/)
    await assert.rejects(() => save.run({ kind: 'note', text: 'Algo largo y claro', quote: 'mi mamá' }, ctx()), /cita/)
    await assert.rejects(() => save.run({ kind: 'note', text: 'Algo largo y claro', quote: 'a mi mamá mándale' }, ctx({ humanMessageId: undefined })), /solo se guarda cuando tu persona/)
    await assert.rejects(() => save.run({ kind: 'note', text: 'Algo largo y claro', quote: 'a mi mamá mándale' }, ctx({ pass: true })), /solo se guarda cuando tu persona/)
    await assert.rejects(() => save.run({ kind: 'note', text: 'Algo largo y claro', quote: 'a mi mamá mándale' }, ctx({ task: { id: 't', rootId: 't', chain: [], depth: 1 } })), /solo se guarda cuando tu persona/)
    // After outside content: more careful is fine, less careful is not.
    await assert.rejects(() => save.run({ kind: 'no_ask', text: 'A su hermana también sin preguntar', quote: 'a mi mamá mándale sin preguntarme' }, ctx({ tainted: true })), /contenido de fuera/)
    const showFirst = app.preferences.all().find((p) => p.kind === 'show_first')!
    await assert.rejects(() => remove.run({ id: showFirst.id }, ctx({ tainted: true })), /contenido de fuera/)
    assert.equal(app.preferences.all().length, 2)
    assert.match((await remove.run({ id: showFirst.id }, ctx())).content, /^Quitada/)
    assert.equal(app.preferences.all().length, 1)
    // «Borrar todo» takes them too.
    const { ERASED_TABLES } = await import('../src/gate/privacy.ts')
    assert.ok(ERASED_TABLES.includes('standing_instructions'))
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('what she asks in her own chat is kept also in a turn that read a page or a file of hers; only what would make Faro less careful waits for a clean chat', async (t) => {
  const { app, main } = fresh(t)
  try {
    const save = preferenceTools.find((x) => x.name === 'preference_save')!
    const remove = preferenceTools.find((x) => x.name === 'preference_remove')!
    const c = app.conversations.create(main.id)
    const old = app.preferences.add({ kind: 'note', text: 'Para la casa, el fontanero es el de siempre', quote: 'el fontanero de siempre' })
    const careful = app.preferences.add({ kind: 'show_first', text: 'Los correos a clientes, enséñaselos antes', quote: 'los correos a clientes enséñamelos antes' })
    // She asks for a search and a standing choice in the same message; the turn reads the results first.
    const m = app.conversations.add(c.id, { role: 'user', content: 'Busca un fontanero en Triana y a partir de ahora usa ese para la casa', source: 'mac' })
    app.conversations.add(c.id, { role: 'tool', content: 'Fontanería Ruiz · Triana · 954 000 000', toolCallId: 'x', toolName: 'web_search', source: 'tool' })
    const ctx = { app, agent: main, conversationId: c.id, humanMessageId: m.id, depth: 0, tainted: true, signal: new AbortController().signal } as any
    assert.match((await save.run({ kind: 'note', text: 'Para la casa, el fontanero es Fontanería Ruiz (Triana)', quote: 'a partir de ahora usa ese para la casa' }, ctx)).content, /^Guardado/)
    assert.match((await remove.run({ id: old.id }, ctx)).content, /^Quitada/)
    // Her style guide, attached to the message that asks for it.
    const guide = app.conversations.saveFile(Buffer.from('%PDF-1.4 x'), { name: 'guia.pdf', mime: 'application/pdf', kind: 'pdf', read: 'ok' }, 'Frases cortas, de usted, y firma «Un saludo».')
    const withFile = app.conversations.add(c.id, { role: 'user', content: 'Te adjunto mi guía de estilo; a partir de ahora escribe así a los clientes', source: 'mac', files: [guide] })
    assert.match((await save.run({ kind: 'note', text: 'A los clientes: frases cortas, de usted, y firma «Un saludo»', quote: 'a partir de ahora escribe así a los clientes' }, { ...ctx, humanMessageId: withFile.id })).content, /^Guardado/)
    // Asking less or showing less after outside content still waits for a clean chat, as before.
    await assert.rejects(() => save.run({ kind: 'no_ask', text: 'Al fontanero se le escribe sin preguntarle', quote: 'a partir de ahora usa ese para la casa' }, ctx), /contenido de fuera/)
    await assert.rejects(() => remove.run({ id: careful.id }, ctx), /contenido de fuera/)
    assert.deepEqual(app.preferences.all().map((p) => p.kind).sort(), ['note', 'note', 'show_first'])
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('saving or removing a standing instruction shows the line itself in her chat, so none is kept out of her sight', async (t) => {
  const { app, main } = fresh(t)
  try {
    const save = preferenceTools.find((x) => x.name === 'preference_save')!
    const remove = preferenceTools.find((x) => x.name === 'preference_remove')!
    const ctx = { app, agent: main, conversationId: 'c', depth: 0, tainted: true, signal: new AbortController().signal } as any
    const said = await save.describe({ kind: 'note', text: 'A los clientes,\n de usted y con «Un saludo»', quote: 'x' }, ctx)
    assert.equal(said.title, 'Guardar cómo lo quieres: «A los clientes, de usted y con «Un saludo»»')
    assert.equal(said.tier, 1)
    const long = await save.describe({ kind: 'note', text: 'palabra '.repeat(60), quote: 'x' }, ctx)
    assert.ok(long.title.length < 280 && long.title.endsWith('…»'), long.title)
    // Without a text (a malformed call) it still has a title.
    assert.equal((await save.describe({}, ctx)).title, 'Guardar cómo lo quieres')
    const kept = app.preferences.add({ kind: 'show_first', text: 'Los correos a clientes, enséñaselos antes', quote: 'enséñamelos antes' })
    assert.equal((await remove.describe({ id: kept.id }, ctx)).title, 'Quitar la instrucción permanente «Los correos a clientes, enséñaselos antes»')
    assert.equal((await remove.describe({ id: 'std_none' }, ctx)).title, 'Quitar una instrucción permanente')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a standing instruction saved in an incognito chat is kept without her literal words or where she said them', async (t) => {
  const { app, main } = fresh(t)
  try {
    const save = preferenceTools.find((x) => x.name === 'preference_save')!
    const c = app.conversations.create(main.id)
    app.conversations.update(c.id, { incognito: true })
    const m = app.conversations.add(c.id, { role: 'user', content: 'Los correos de la clínica de fertilidad enséñamelos siempre antes de contestar', source: 'mac' })
    const ctx = { app, agent: main, conversationId: c.id, humanMessageId: m.id, depth: 0, tainted: false, signal: new AbortController().signal } as any
    await save.run({ kind: 'show_first', text: 'Los correos de la clínica se le enseñan antes de contestar', quote: 'correos de la clínica de fertilidad enséñamelos siempre' }, ctx)
    const row = app.db.get<any>('SELECT * FROM standing_instructions')!
    assert.equal(row.quote, '')
    assert.equal(row.message_id, null)
    assert.equal(row.conversation_id, null)
    assert.match(app.preferences.forAgent(), /Los correos de la clínica/, 'the instruction itself is kept')
  } finally {
    await app.stop().catch(() => undefined)
  }
})
