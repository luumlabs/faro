import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '../src/api/store.ts'
import { lineEvents, liveLine, rowLine, rowNote, stepRows, workSummary } from '../src/components/chat/work.ts'

/*
 * The one line over a turn (src/components/chat/work.ts): what it says while Faro works and what it says it did.
 * The rule under test, again and again: only what happened is said as done.
 */

let seq = 0
const at = (s: number) => new Date(Date.UTC(2026, 10, 10, 18, 0, s)).toISOString()
function msg(over: Partial<Message> & Pick<Message, 'role'>): Message {
  seq++
  return { id: `m${seq}`, seq, conversationId: 'c', content: '', reasoning: '', source: over.role === 'tool' ? 'tool' : 'agent', hidden: false, createdAt: at(seq), ...over }
}
const call = (name: string, args: Record<string, unknown> = {}, content = '') => msg({ role: 'assistant', content, toolCalls: [{ id: `k${seq + 1}`, name, arguments: JSON.stringify(args) }] })
const result = (of: Message, content: string, over: Partial<Message> = {}) => msg({ role: 'tool', content, toolCallId: of.toolCalls![0]!.id, toolName: of.toolCalls![0]!.name, ...over })

test('done, the line says what was done, in Faro’s own voice, as one sentence', () => {
  const s = call('web_search', { query: 'Sony WH-1000XM5 precio' })
  const sr = result(s, '- Tienda — https://tienda-x.example/a\n- Otra — https://otra-tienda.example/b')
  const f1 = call('web_fetch', { url: 'https://www.tienda-x.example/a' })
  const r1 = result(f1, '# Auriculares\nhttps://www.tienda-x.example/a\n\n54,99')
  const f2 = call('web_fetch', { url: 'https://otra-tienda.example/b' })
  const r2 = result(f2, '# Auriculares\nhttps://otra-tienda.example/b\n\n329')
  const sum = workSummary([s, sr, f1, r1, f2, r2])
  assert.equal(sum.text, 'Busqué «Sony WH-1000XM5 precio» y leí tienda-x.example y 1 más')
  assert.equal(sum.count, 3)
  assert.equal(sum.trouble, false)
  assert.deepEqual(workSummary([]), { text: '', count: 0, trouble: false })
})

test('a step that was blocked, unconfirmed, failed, refused or only asked is never said as done', () => {
  const click = call('browser_click', { para_que: 'pagar' })
  const blocked = result(click, 'Ahora en: Pago — https://tienda.example/pago', { outcome: 'blocked' })
  assert.doesNotMatch(workSummary([click, blocked]).text, /us[éo]|puls[éo]/i)
  assert.equal(workSummary([click, blocked]).text, 'Un paso quedó bloqueado')
  assert.equal(workSummary([click, blocked]).trouble, true)

  const unverified = result(click, 'Enviado.', { outcome: 'unverified' })
  assert.equal(workSummary([click, unverified]).text, 'Un paso quedó sin confirmar')

  const shell = call('shell_run', { command: 'ls' })
  assert.equal(workSummary([shell, result(shell, 'Error: no existe')]).text, 'Un paso no salió')
  assert.equal(workSummary([shell, result(shell, 'Le pedí permiso a tu persona para «Ejecutar ls».')]).text, 'Pedí permiso')
  const refused = workSummary([shell, result(shell, 'Tu persona dijo que no')])
  assert.doesNotMatch(refused.text, /terminal/i)
  assert.equal(refused.trouble, true)

  // A call that never got its result: under way while the run is, left unfinished once it is over.
  assert.equal(workSummary([shell], { live: true }).text, 'Usé la terminal')
  assert.equal(workSummary([shell]).text, 'Un paso quedó sin terminar')
  assert.equal(workSummary([shell]).trouble, true)

  // The same call with a plain result is the one case that reads as done.
  assert.equal(workSummary([shell, result(shell, 'a.txt')]).text, 'Usé la terminal')

  // What went wrong is said even when much went well.
  const s1 = call('web_search', { query: 'a' })
  const f1 = call('web_fetch', { url: 'https://uno.example' })
  const n1 = call('notes_search', { query: 'x' })
  const many = workSummary([s1, result(s1, 'ok'), f1, result(f1, '# T\nhttps://uno.example\n\nx'), n1, result(n1, 'ok'), click, blocked])
  assert.match(many.text, /y un paso quedó bloqueado$/)
})

test('the rows keep each step’s own state; no result while the run is over is «sin terminar», not done', () => {
  const s = call('web_search', { query: 'oro' })
  const f = call('web_fetch', { url: 'https://kitco.com' })
  const rows = stepRows({ conversationId: 'c', messages: [s, result(s, 'Sin resultados'), f], live: false })
  assert.deepEqual(rows.map((r) => r.state), ['done', 'stopped'])
  assert.equal(rowNote(rows[1]!), 'sin terminar')
  const live = stepRows({ conversationId: 'c', messages: [s, result(s, 'Sin resultados'), f], live: true })
  assert.deepEqual(live.map((r) => r.state), ['done', 'running'])
  assert.equal(rowLine(live[1]!), 'Leyendo kitco.com')
  const blocked = stepRows({ conversationId: 'c', messages: [f, result(f, 'x', { outcome: 'blocked' })], live: false })
  assert.equal(blocked[0]!.state, 'blocked')
  assert.equal(rowNote(blocked[0]!), 'Bloqueado')
})

test('while it works the line says the step under way; before any step, that it thinks', () => {
  assert.deepEqual(liveLine([]), { key: 't', text: 'Pensando', state: 'thinking' })
  assert.equal(liveLine([], { long: true }).text, 'Todavía pensando')
  const s = call('web_search', { query: 'precio del oro' })
  const rows = stepRows({ conversationId: 'c', messages: [s], live: true })
  const now = liveLine(lineEvents([s], rows, []))
  assert.equal(now.text, 'Buscando «precio del oro»')
  assert.equal(now.state, 'running')
  // Done and nothing else under way: the last thing it did, in its own voice.
  const done = [s, result(s, '- Oro — https://kitco.com/x')]
  assert.equal(liveLine(lineEvents(done, stepRows({ conversationId: 'c', messages: done, live: true }), [])).text, 'Busqué «precio del oro»')
})

test('a burst of the same step is one line that counts; a note on the way is said as one sentence', () => {
  const clicks = [1, 2, 3].flatMap(() => {
    const c = call('browser_click')
    return [c, result(c, 'Ahora en: Tienda — https://tienda.example/')]
  })
  const rows = stepRows({ conversationId: 'c', messages: clicks, live: true })
  assert.equal(liveLine(lineEvents(clicks, rows, [])).text, 'Pulsé 3 botones')
  const note = call('web_fetch', { url: 'https://kitco.com' }, 'Voy a mirar el precio en **Kitco**. Luego comparo.')
  const withNote = [note]
  const events = lineEvents(withNote, stepRows({ conversationId: 'c', messages: withNote, live: true }), [{ id: note.id, text: note.content }])
  assert.deepEqual(events.map((e) => ('note' in e ? 'note' : 'step')), ['note', 'step'])
  // The step under way is what the line says; the note is in the list when it is opened.
  assert.equal(liveLine(events).text, 'Leyendo kitco.com')
})

test('a call whose name, action or step is one every object inherits is drawn like an unknown one, never thrown', () => {
  // The model's raw calls are stored and drawn whatever they say (a page that injected it, a degenerate loop): a
  // throw here unmounted the whole app, every time that conversation opened.
  const odd = ['__proto__', 'constructor', 'toString', 'valueOf', '__defineGetter__', 'hasOwnProperty']
  const calls = [
    ...odd.flatMap((action) => [call('mac_actions', { steps: [{ action }] }), call('browser_actions', { steps: [{ action }] })]),
    ...odd.flatMap((paso) => [call('proton_connect', { paso }), call('agent_task_update', { state: paso })]),
    ...odd.map((type) => call('show_chart', { charts: [{ type }] })),
    ...odd.map((name) => call(name)),
  ]
  const rows = stepRows({ conversationId: 'c', messages: calls, live: false })
  assert.equal(rows.length, calls.length)
  for (const r of rows) assert.equal(typeof rowLine(r), 'string')
  assert.equal(typeof workSummary(calls).text, 'string')
  // An odd step reads as the tool's generic words; a known one still as its own.
  const title = (paso: string) => rowLine(stepRows({ conversationId: 'c', messages: [call('proton_connect', { paso })], live: false })[0]!)
  assert.equal(title('toString'), title('otra-cosa'))
  assert.notEqual(title('instalar'), title('otra-cosa'))
})

test('waiting on her: the line says so and names no step as done', () => {
  const pay = call('payment_authorize', { merchant: 'tienda-x' })
  const rows = stepRows({ conversationId: 'c', messages: [pay], live: true, waiting: true, asked: ['payment_authorize'] })
  assert.equal(rows[0]!.state, 'waiting')
  const now = liveLine(lineEvents([pay], rows, []), { waiting: true })
  assert.equal(now.state, 'waiting')
  assert.equal(now.note, 'espera tu permiso')
  assert.equal(liveLine([], { waiting: true }).text, 'Espera tu permiso')
  assert.equal(liveLine([], { retries: 1 }).text, 'Vuelvo a intentarlo…')
  assert.equal(liveLine([], { retries: 2 }).text, 'Estoy tardando más de lo normal')
})
