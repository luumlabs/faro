import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * A page the agent has left keeps its text and lets go of its list of links and buttons (agents/conversations.ts
 * withoutOldOutlines).
 *
 * It should feel fluid. A turn that read seven forum pages carried 104,000 tokens by its last step. Each reading was
 * about 16,000 characters, 10,000 of them the outline of what could be pressed on a page the agent had already
 * left. Steps averaged 80–90,000 tokens that day, enough to run through a provider's balance and a plan's limit.
 *   - the page in front keeps its outline, on every screen of it that was read (its references hold while it lives);
 *   - what was read on the pages it left stays, to quote and answer from;
 *   - a reading changes once, when another page is read after it, and never back: a provider's cached prefix holds;
 *   - nothing stored changes, and nothing but a browser's page reading is touched.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { withoutOldOutlines, OLD_OUTLINE } = await import('../src/agents/conversations.ts')
const { snapshotText } = await import('../src/tools/browser.ts')

import type { ChatMessage } from '../src/providers/types.ts'

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

/** A page reading as the browser tools write it. */
const reading = (title: string, text: string, links = 40) =>
  snapshotText({ url: `https://old.reddit.com/r/${title}/`, title, text, elements: Array.from({ length: links }, (_, i) => `[e${i}] link "${title} ${i}"`).join('\n') } as any)
const tool = (name: string, content: string, id: string): ChatMessage => ({ role: 'tool', content, toolName: name, toolCallId: id })

test('only the page in front keeps its outline; what was read on the others stays', () => {
  const first = reading('ejemplo', 'lector_uno: does it try things first, before explaining?')
  const second = reading('ShowYourApp', 'lector_dos: a few questions about local models')
  const third = reading('ClaudeCode', 'lector_tres: good job')
  assert.match(first, /\n\n## Texto\nlector_uno: does it try things first[\s\S]*\n\n## Elementos\n\[e0\] link "ejemplo 0"/)
  const sent = withoutOldOutlines([
    { role: 'user', content: 'revisa los comentarios nuevos' },
    tool('browser_open', first, 'a'),
    tool('browser_open', second, 'b'),
    tool('web_search', 'resultados\n\n## Elementos\nno es una lectura del navegador', 'c'),
    tool('browser_click', 'Ahora en: ClaudeCode\n\n## Cambios (+ nuevo, ~ cambió, - ya no está)\n+ [e99] button "Reply"', 'd'),
    tool('browser_open', third, 'e'),
    // The same page, further down: another screen of the page in front.
    tool('browser_scroll', third.replace('lector_tres: good job', 'ejemplo_faro: thanks'), 'g'),
    tool('browser_click', 'Ahora en: ClaudeCode\n\n## Cambios (+ nuevo, ~ cambió, - ya no está)\n+ [e7] textbox "Comment"', 'f'),
  ])
  const said = sent.map((m) => m.content)
  // The two pages it left: their words, and one line where the list was.
  for (const [i, words] of [[1, 'lector_uno: does it try things first'], [2, 'lector_dos: a few questions']] as const) {
    assert.ok(said[i]!.includes(words))
    assert.ok(said[i]!.endsWith(OLD_OUTLINE))
    assert.doesNotMatch(said[i]!, /\[e\d+\] link/)
  }
  assert.equal(OLD_OUTLINE, '\n\n## Elementos\n(Lista de una página que ya dejaste, quitada para aligerar: vuelve a leerla si necesitas actuar en ella.)')
  // Another tool's words, a diff, both screens of the page in front and what happened on it since: as they were.
  assert.equal(said[3], 'resultados\n\n## Elementos\nno es una lectura del navegador')
  assert.match(said[4]!, /\+ \[e99\] button "Reply"/)
  assert.equal(said[5], third)
  assert.match(said[6]!, /ejemplo_faro: thanks[\s\S]*\[e0\] link "ClaudeCode 0"/)
  assert.match(said[7]!, /\+ \[e7\] textbox "Comment"/)
  // It weighs what it should: most of an old reading was its list.
  assert.ok(said[1]!.length < first.length / 3, `${said[1]!.length} of ${first.length}`)
})

test('one page, or none, is left alone; a reading changes once and never back, even when the agent returns to that page', () => {
  const only = [{ role: 'user', content: 'abre reddit' } as ChatMessage, tool('browser_open', reading('ejemplo', 'texto'), 'a')]
  assert.deepEqual(withoutOldOutlines(only), only)
  assert.deepEqual(withoutOldOutlines([{ role: 'user', content: 'hola' }]), [{ role: 'user', content: 'hola' }])
  const twice = [tool('browser_open', reading('ejemplo', 'arriba'), 'a'), tool('browser_scroll', reading('ejemplo', 'abajo'), 'b')]
  assert.deepEqual(withoutOldOutlines(twice), twice, 'two screens of one page')
  // The same page still, whatever else its first line says (tools/browser.ts, tools/types.ts): it is not «left».
  const loading = reading('ejemplo', 'arriba').replace(/^[^\n]*/, (line) => `${line} (todavía carga algo, pero ya se puede leer)`)
  const unsure = `No pude confirmar el resultado de este paso. ${reading('ejemplo', 'más abajo')}`
  const dashed = [tool('browser_open', loading, 'a'), tool('browser_click', unsure, 'b'), tool('browser_scroll', reading('ejemplo', 'abajo'), 'c')]
  assert.deepEqual(withoutOldOutlines(dashed), dashed)
  // Back on a page it had left: the old reading of it stays light (what was sent before is not rewritten).
  const back = withoutOldOutlines([tool('browser_open', reading('ejemplo', 'arriba'), 'a'), tool('browser_open', reading('Otra', 'x'), 'b'), tool('browser_open', reading('ejemplo', 'arriba'), 'c')])
  assert.deepEqual(back.map((m) => m.content.endsWith(OLD_OUTLINE)), [true, true, false])
  // A page whose own text says «## Elementos» loses only the real outline, which comes last.
  const tricky = reading('Docs', 'Sección\n\n## Elementos\nde la tabla periódica', 3)
  const two = withoutOldOutlines([tool('browser_open', tricky, 'a'), tool('browser_open', reading('Otra', 'x'), 'b')])
  assert.ok(two[0]!.content.includes('## Elementos\nde la tabla periódica'))
  assert.ok(two[0]!.content.endsWith(OLD_OUTLINE))
  // What a provider cached of the earlier steps is still what it is sent: lightening again changes nothing more.
  const three = withoutOldOutlines([...two.slice(0, 1), tool('browser_open', reading('Otra', 'x'), 'b'), tool('browser_open', reading('Tercera', 'y'), 'c')])
  assert.equal(three[0]!.content, two[0]!.content)
  assert.equal(withoutOldOutlines(three)[1]!.content, three[1]!.content)
})

test('the model is sent the lighter history; what is stored is whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-ligero-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  try {
    const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
    const c = app.conversations.create(main.id)
    app.conversations.add(c.id, { role: 'user', content: 'revisa los comentarios nuevos', source: 'mac' })
    const pages = ['ejemplo', 'ShowYourApp', 'ClaudeCode'].map((t) => reading(t, `lo que dice ${t}`))
    pages.forEach((page, i) => {
      app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: `t${i}`, name: 'browser_open', arguments: '{}' }] })
      app.conversations.add(c.id, { role: 'tool', content: page, toolCallId: `t${i}`, toolName: 'browser_open' })
    })
    const sent = app.conversations.history(app.conversations.get(c.id), false).filter((m) => m.role === 'tool')
    assert.deepEqual(sent.map((m) => m.content.includes('[e0] link')), [false, false, true])
    assert.deepEqual(sent.map((m) => /lo que dice (ejemplo|ShowYourApp|ClaudeCode)/.test(m.content)), [true, true, true])
    assert.deepEqual(app.conversations.messages(c.id, { includeHidden: true }).filter((m) => m.role === 'tool').map((m) => m.content), pages)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('her chat can go back: the messages before one of them, a page at a time, in order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-anteriores-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  try {
    const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
    const c = app.conversations.create(main.id)
    for (let i = 1; i <= 25; i++) app.conversations.add(c.id, { role: i % 2 ? 'user' : 'assistant', content: `m${i}`, source: i % 2 ? 'mac' : undefined } as any)
    app.conversations.add(c.id, { role: 'user', content: 'nota oculta', source: 'continue', hidden: true })
    const said = (opts: Parameters<typeof app.conversations.messages>[1]) => app.conversations.messages(c.id, opts).map((m) => m.content)
    // The last page, as the chat opens.
    const last = app.conversations.messages(c.id, { limit: 10 })
    assert.deepEqual(last.map((m) => m.content), ['m16', 'm17', 'm18', 'm19', 'm20', 'm21', 'm22', 'm23', 'm24', 'm25'])
    // What came before its first message, and before that; then nothing.
    const before = app.conversations.messages(c.id, { limit: 10, beforeSeq: last[0]!.seq })
    assert.deepEqual(before.map((m) => m.content), ['m6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12', 'm13', 'm14', 'm15'])
    assert.deepEqual(said({ limit: 10, beforeSeq: before[0]!.seq }), ['m1', 'm2', 'm3', 'm4', 'm5'])
    assert.deepEqual(said({ limit: 10, beforeSeq: 1 }), [])
    // A reload of everything from where she went back to: the same stretch, whole.
    assert.equal(said({ afterSeq: before[0]!.seq - 1, limit: 1000 }).length, 20)
    // The route takes it as `before`: the same page through HTTP.
    const { Auth } = await import('../src/api/auth.ts')
    const { createApi } = await import('../src/api/http.ts')
    const { createServer } = await import('node:http')
    const ADMIN = 'a'.repeat(32)
    const handle = createApi(app, new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
    const server = createServer((req, res) => void handle(req, res))
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
    try {
      const page = await fetch(`http://127.0.0.1:${port}/api/conversations/${c.id}/messages?before=${last[0]!.seq}&limit=10`, { headers: { authorization: `Bearer ${ADMIN}` } })
      assert.equal(page.status, 200)
      assert.deepEqual(((await page.json()) as { content: string }[]).map((m) => m.content), before.map((m) => m.content))
    } finally {
      server.closeAllConnections()
      server.close()
    }
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('her sessions can be searched: by what was said or the title, newest first, with the bit that says it; never an incognito one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-buscar-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  try {
    const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
    const one = app.conversations.create(main.id, 'chat', 'Viaje')
    app.conversations.add(one.id, { role: 'user', content: 'Mira vuelos a Lima para el martes, el más barato que salga por la mañana.', source: 'mac' })
    const two = app.conversations.create(main.id, 'chat', 'Lima: hoteles')
    app.conversations.add(two.id, { role: 'assistant', content: 'Te dejé tres hoteles.', source: 'agent' })
    const hidden = app.conversations.create(main.id, 'chat', '')
    app.conversations.add(hidden.id, { role: 'user', content: 'nota interna sobre Lima', source: 'continue', hidden: true })
    const secret = app.conversations.create(main.id, 'chat', '')
    app.conversations.update(secret.id, { incognito: true })
    app.conversations.add(secret.id, { role: 'user', content: 'algo de Lima en incógnito', source: 'mac' })
    const found = app.conversations.search(main.id, 'lima')
    assert.deepEqual(found.map((c) => c.id).sort(), [one.id, two.id].sort())
    assert.equal(found.find((c) => c.id === one.id)!.match, 'Mira vuelos a Lima para el martes, el más barato que salga por la mañana.')
    assert.equal(found.find((c) => c.id === two.id)!.match, '', 'found by its title')
    // Without accents nor case, both ways; and the bit shown starts just before the words, at a word.
    const three = app.conversations.create(main.id, 'chat', 'Cita')
    app.conversations.add(three.id, { role: 'user', content: 'Primero quiero repasar el contrato del alquiler y después llamar a José Ñúñez por lo de la reunión del jueves.', source: 'iphone' })
    for (const q of ['jose', 'JOSÉ', 'nunez', 'reunion']) assert.deepEqual(app.conversations.search(main.id, q).map((c) => c.id), [three.id], q)
    assert.match(app.conversations.search(main.id, 'jose')[0]!.match, /^…[^ ]* ?[\s\S]{0,20}José Ñúñez/)
    assert.ok(app.conversations.search(main.id, 'reunion')[0]!.match.indexOf('reunión') < 25)
    // Wildcards are words, not patterns; too short is nothing.
    assert.deepEqual(app.conversations.search(main.id, '%'), [])
    assert.deepEqual(app.conversations.search(main.id, '_a'), [])
  } finally {
    await app.stop().catch(() => undefined)
  }
})
