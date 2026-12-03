import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * A chat's title is plain words (shared/plain-title.ts): the sessions list and the chat's header show it as text.
 * What an agent wrote never stands there with its Markdown: a new agent's hello, the last line of a chat with no title
 * yet, the line a search found, a title Faro or an agent gave a conversation. Her own words name a chat as she typed
 * them. Every name here is made up.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { plainTitle } = await import('../../shared/plain-title.ts')

function fresh() {
  setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-titulos-'))
  const app = new App({ dataDir: dir })
  return { app, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const MARKS = /\*\*|__|~~|`|^#|\]\(/m

test('the words of Markdown without its marks, on one line; a name with underscores and a lone asterisk stay', () => {
  assert.equal(plainTitle('Hola. Soy **Rumbo**: tus viajes, de principio a fin.'), 'Hola. Soy Rumbo: tus viajes, de principio a fin.')
  // The list cuts its line at 140 characters: a bold cut in half loses its mark too.
  assert.equal(plainTitle('Hola. Soy **Rum'), 'Hola. Soy Rum')
  assert.equal(plainTitle('# Resumen\n- **Vuelo** a _Lisboa_ el `martes`\n- [Hotel Mar](https://hotel.example/a)'), 'Resumen Vuelo a Lisboa el martes Hotel Mar')
  assert.equal(plainTitle('> Lo que dijo *ella*: ~~no~~ sí\n1. Primero\n2) Segundo'), 'Lo que dijo ella: no sí Primero Segundo')
  assert.equal(plainTitle('```\nnpm test\n```'), 'npm test')
  assert.equal(plainTitle('![Mapa](https://x.example/m.png) del viaje'), 'Mapa del viaje')
  assert.equal(plainTitle('notas_del_viaje_final.pdf y 5 * 3'), 'notas_del_viaje_final.pdf y 5 * 3')
  assert.equal(plainTitle('  Vuelos   a\tRoma  '), 'Vuelos a Roma')
  // Nothing but marks: it stays as it was rather than leaving a chat with no name.
  assert.equal(plainTitle('**'), '**')
  assert.equal(plainTitle(''), '')
})

test('a new agent\'s chat is named for meeting it, and so is Faro\'s first chat when it greets: never its hello', () => {
  const { app, cleanup } = fresh()
  app.db.setSetting('user.name', 'Lucía')
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  app.introduce(main)
  const first = app.conversations.current(main.id)
  assert.equal(first.title, `Conoce a ${main.name}`)
  assert.match(app.conversations.messages(first.id)[0]!.content, /\*\*/, 'the hello keeps its bold in the chat')
  cleanup()
  // A chat that already has a name keeps it (the first look's «Bienvenida», when its turn fails and the hello stands in).
  const other = fresh()
  const faro = other.app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  const welcome = other.app.conversations.create(faro.id, 'chat', 'Bienvenida')
  other.app.introduce(faro)
  assert.equal(other.app.conversations.messages(welcome.id).length, 1)
  assert.equal(other.app.conversations.get(welcome.id).title, 'Bienvenida')
  other.cleanup()
})

test('the sessions list never shows Markdown: a chat with no title is named by its last line, plain', () => {
  const { app, cleanup } = fresh()
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  const chat = app.conversations.create(main.id)
  app.conversations.add(chat.id, { role: 'assistant', content: '## Tu semana\n- **Lunes**: dentista a las `17:00`\n- Ver [el plan](https://plan.example/x)', source: 'agent' } as any)
  const listed = app.conversations.list(main.id).find((c) => c.id === chat.id)!
  assert.equal(listed.title, '')
  assert.equal(listed.lastMessage, 'Tu semana Lunes: dentista a las 17:00 Ver el plan')
  // What a search found reads the same way.
  const [found] = app.conversations.search(main.id, 'dentista')
  assert.ok(found)
  assert.doesNotMatch(found.match, MARKS)
  assert.match(found.match, /Lunes: dentista a las 17:00/)
  cleanup()
})

test('a title Faro or an agent gives a conversation is plain words; her own words name a chat as she typed them', () => {
  const { app, cleanup } = fresh()
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  const given = app.conversations.create(main.id, 'chat', 'De Faro: **urgente**, mira el `recibo`')
  assert.equal(app.conversations.get(given.id).title, 'De Faro: urgente, mira el recibo')
  const task = app.conversations.create(main.id, 'task', '# Revisar *facturas* de luz')
  assert.equal(app.conversations.get(task.id).title, 'Revisar facturas de luz')
  const scheduled = app.tasks.create({ agentId: main.id, title: '# Revisar *estanterías*', instructions: 'Revisa las estanterías', schedule: { type: 'interval', minutes: 30 } })
  assert.equal(app.conversations.get(scheduled.conversationId!).title, 'Revisar estanterías')
  // Her words, as she typed them (a forget recognizes a title made from her message by its very words: memory/forget.ts).
  const hers = app.conversations.create(main.id)
  app.conversations.update(hers.id, { title: 'Cuánto es 2*3*4 y **por qué**' })
  assert.equal(app.conversations.get(hers.id).title, 'Cuánto es 2*3*4 y **por qué**')
  cleanup()
})

test('every title given at creation goes through the one door that makes it plain', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
  const conversations = read('../src/agents/conversations.ts')
  assert.match(conversations, /lastMessage: r\.last_message \? plainTitle\(r\.last_message\) : undefined/)
  assert.match(conversations, /match: hit === undefined \? '' : plainTitle\(snippet\(hit, plan\.q\)\)/)
  assert.match(read('../src/app.ts'), /if \(!conversation\.title\) this\.conversations\.update\(conversation\.id, \{ title: say\('app\.conoceA', \{ agent: agent\.name \}\) \}\)/)
  // The sessions sheet names an untitled chat by plain words too, whatever Mac it talks to.
  assert.match(read('../../ui/src/chat/Sessions.tsx'), /\{c\.title \|\| plainTitle\(c\.lastMessage \|\| c\.match \|\| ''\) \|\| t\('chat\.sesionNueva'\)\}/)
})
