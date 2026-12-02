import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '../src/api/store.ts'
import { burstLine, stepRows, workSummary } from '../src/components/chat/work.ts'
import { describeStep, sayStep, words } from '../src/components/chat/steps.ts'
import { outsideKey } from '../src/components/approval-model.ts'
import { tIn } from '../src/i18n/index.ts'

process.env.FARO_SECRETS = 'file'

/*
 * What the line over an answer says of the pictures a turn showed, and of the tools that had no words of their own:
 *   - a gallery of four pictures is four shown, not «una imagen»;
 *   - no tool Faro gives an agent is named by its raw name («Ask person»): each has words in Spanish and English.
 */

const at = '2026-11-23T10:00:00.000Z'
const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: JSON.stringify(args) })
/** A turn: one assistant message with the calls, and a tool message with each one's result. */
function turn(calls: { id: string; name: string; arguments: string }[], result = 'Mostré a tu persona una imagen.'): Message[] {
  return [
    { id: 'a1', seq: 1, conversationId: 'c', role: 'assistant', content: '', source: 'agent', hidden: false, createdAt: at, toolCalls: calls } as Message,
    ...calls.map((c, k) => ({ id: `r${k}`, seq: 2 + k, conversationId: 'c', role: 'tool', content: result, toolCallId: c.id, toolName: c.name, source: 'tool', hidden: false, createdAt: at }) as Message),
  ]
}
const pictures = (n: number) => Array.from({ length: n }, (_, i) => ({ image: `img_${'a'.repeat(5)}${i}` }))

// ── The pictures a turn showed ──────────────────────────────────────────────────────────────────────────

test('a gallery of four pictures is said as four, and one picture as one', () => {
  assert.equal(workSummary(turn([call('k1', 'show_image', { images: pictures(4) })])).text, 'Te mostré 4 imágenes')
  assert.equal(workSummary(turn([call('k1', 'show_image', { image: 'last' })])).text, 'Te mostré una imagen')
  assert.equal(workSummary(turn([call('k1', 'show_image', { images: pictures(1) })])).text, 'Te mostré una imagen')
})

test('the pictures of several calls are added up', () => {
  const both = turn([call('k1', 'show_image', { images: pictures(4) }), call('k2', 'show_image', { image: 'img_bbbbbb' })])
  assert.equal(workSummary(both).text, 'Te mostré 5 imágenes')
})

test('a comparison or a step by step keeps its own words, whatever its pictures', () => {
  assert.equal(workSummary(turn([call('k1', 'show_image', { mode: 'compare', images: pictures(2) })])).text, 'Te mostré una comparativa')
  assert.equal(workSummary(turn([call('k1', 'show_image', { mode: 'proof', images: pictures(3) })])).text, 'Te mostré el paso a paso')
})

test('the step of a gallery says how many pictures it showed, and the burst of finished steps adds them up', () => {
  const messages = turn([call('k1', 'show_image', { images: pictures(3) }), call('k2', 'show_image', { images: pictures(2) })])
  const rows = stepRows({ conversationId: 'c', messages })
  assert.equal(rows[0]!.view.title, 'Te mostré 3 imágenes')
  assert.equal(burstLine(rows), 'Te mostré 5 imágenes')
  // While it is showing them, only that it is.
  assert.equal(describeStep({ id: 'x', name: 'show_image', args: { images: pictures(3) }, pending: true }, new Map()).title, 'Mostrándote unas imágenes')
})

test('in English the same numbers are said', () => {
  assert.equal(tIn('en', 'chat.mostroNImagenes', { n: 4 }), 'Showed you 4 images')
})

// ── Tools with words of their own ───────────────────────────────────────────────────────────────────────

/** The first line of what each tool Faro offers is said as in the chat: never its name. */
const sayIt = (name: string) => sayStep({ name, args: {}, result: 'hecho' }, { done: true })

test('ask_person is a question put to her, said so while it waits and when it is over', () => {
  assert.equal(words('ask_person')[0], 'question')
  assert.equal(sayIt('ask_person'), 'Te pregunté algo')
  assert.equal(sayStep({ name: 'ask_person', args: {}, result: undefined }, { done: false }), 'Preguntándote algo')
  assert.equal(workSummary(turn([call('k1', 'ask_person', { question: '¿Cuándo?' })], 'Preguntado')).text, 'Te pregunté algo')
  assert.equal(workSummary(turn([call('k1', 'ask_person', { question: 'a' }), call('k2', 'ask_person', { question: 'b' })], 'Preguntado')).text, 'Te pregunté 2 cosas')
  assert.equal(tIn('en', 'chat.preguntoAlgo'), 'Asked you something')
})

test('each new set of words is written in Spanish and in English, and the English is not the Spanish', () => {
  const keys = ['preguntoAlgo', 'preguntoNCosas', 'preguntandoteAlgo', 'cerroUnaPregunta', 'cerrandoUnaPregunta', 'miroComoEstaFaro', 'mirandoComoEstaFaro', 'cambioUnAjusteDeFaro', 'cambiandoUnAjusteDeFaro', 'usoElCofre', 'usandoElCofre', 'cambioTuCalendario', 'cambiandoTuCalendario', 'guardoTuArchivo', 'guardandoTuArchivo', 'tePregunte', 'cambie']
  for (const key of keys) {
    const [es, en] = [tIn('es', `chat.${key}` as never), tIn('en', `chat.${key}` as never)]
    assert.ok(es && en, key)
    assert.notEqual(es, en, `${key}: the English says what the Spanish does`)
    assert.doesNotMatch(en, /[áéíóúñ¿¡]/, `${key}: «${en}» is not English`)
  }
})

test('no tool is named by its raw name in the line over an answer', async () => {
  const { allToolNames } = await import('../../server/src/tools/registry.ts')
  const names = allToolNames()
  assert.ok(names.length > 90, 'the whole list of tools is read')
  const raw = names.filter((name) => words(name)[0].startsWith('tool:'))
  assert.deepEqual(raw, [], `these show their raw name: ${raw.join(', ')}`)
  for (const name of names) {
    const [kind, w] = words(name)
    for (const text of [w.did, w.doing]) {
      assert.ok(text.trim(), `${name} (${kind}) says nothing`)
      assert.doesNotMatch(text, /_/, `${name} (${kind}) says «${text}»`)
    }
  }
})

test('a step of a tool Faro no longer has (its own Finanzas and Actual) is a step in the generic words, never its old name', () => {
  // Conversations she kept may still hold them; drawing them must not throw.
  for (const name of ['finance_accounts', 'finance_transactions', 'finance_sync', 'finance_create_account', 'finance_review_candidates', 'actual_status', 'actual_open', 'actual_point']) {
    assert.equal(words(name)[0], 'other', name)
    assert.equal(sayIt(name), 'Hice un paso más', name)
    assert.equal(describeStep({ id: 'x', name, args: { account: 'Cuenta corriente', paso: 'banco' }, result: { content: 'Hecho' } } as never, new Map()).title, 'Hice un paso más', name)
    assert.equal(describeStep({ id: 'x', name, args: {}, pending: true } as never, new Map()).title, 'Trabajando', name)
  }
  const old = turn([call('k1', 'finance_transactions', { account: 'Cuenta corriente' }), call('k2', 'actual_open', { paso: 'banco' })], 'Hecho')
  assert.deepEqual(stepRows({ conversationId: 'c', messages: old }).map((r) => r.view.title), ['Hice un paso más', 'Hice un paso más'])
  assert.equal(workSummary(old).text, 'Hice 2 pasos más')
  // What it read is outside text in the general words.
  assert.equal(outsideKey('finance_transactions'), null)
})

// ── What each piece is ──────────────────────────────────────────────────────────────────────────────────

/*
 * The line over an answer names what was shown, as the server drew it (the result's visual): a calendar is not «una
 * gráfica», nor are steps, a comparison, a diagram, a tree or a ficha. The visuals here are the server's own reading
 * of what the model wrote (visual-schema.ts), so the names it accepts are the names the line reads.
 */

const { readBoard, readShowImage } = await import('../../server/src/tools/visual-schema.ts')
const ours = { resolve: (ref: string) => (/^img_[a-z0-9]+$/.test(ref) ? ref : undefined) }

/**
 * One call to a visual tool and its result, carrying the visual the server made of `args` (none if it refused it), or
 * of `shown` when what it could show was less than what was asked (a picture it could not have).
 */
function drawn(name: 'show_chart' | 'show_image', args: Record<string, unknown>, id = 'k1', shown = args): Message[] {
  const r = name === 'show_chart' ? readBoard(shown, ours) : readShowImage(shown, ours)
  return [
    { id: `a-${id}`, seq: 1, conversationId: 'c', role: 'assistant', content: '', source: 'agent', hidden: false, createdAt: at, toolCalls: [{ id, name, arguments: JSON.stringify(args) }] } as Message,
    { id: `r-${id}`, seq: 2, conversationId: 'c', role: 'tool', content: r.value ? 'Mostré a tu persona lo pedido.' : 'No se mostró nada: corrige esto.', toolCallId: id, toolName: name, source: 'tool', hidden: false, createdAt: at, ...(r.value ? { visual: r.value } : {}) } as Message,
  ]
}
const said = (messages: Message[]) => workSummary(messages).text
const stepTitle = (messages: Message[]) => stepRows({ conversationId: 'c', messages })[0]!.view.title

const day = (date: string, title: string, time?: string) => ({ date, title, ...(time ? { time } : {}) })
const PIECES: [piece: Record<string, unknown>, line: string][] = [
  [{ type: 'calendar', view: 'week', events: [day('2026-11-24', 'Dentista', '09:30'), day('2026-11-26', 'Cena con Lucía', '21:00')] }, 'Te mostré un calendario'],
  [{ type: 'steps', items: [{ title: 'Pedir presupuestos', status: 'done' }, { title: 'Elegir mudanza' }] }, 'Te preparé los pasos'],
  [{ type: 'checklist', items: ['Pasaporte', 'Cargador'] }, 'Te preparé una lista'],
  [{ type: 'timeline', events: [{ date: '2026-01-10', title: 'Firma' }, { date: '2026-03-01', title: 'Llaves' }] }, 'Te preparé una línea de tiempo'],
  [{ type: 'comparison', options: [{ name: 'Tren', pros: ['Cómodo'] }, { name: 'Coche', pros: ['Flexible'] }] }, 'Te preparé una comparación'],
  [{ type: 'tree', root: { label: 'Casa', children: [{ label: 'Cocina' }, { label: 'Salón' }] } }, 'Dibujé un esquema'],
  [{ type: 'diagram', nodes: [{ id: 'a', label: 'Pedido' }, { id: 'b', label: 'Pago' }], edges: [{ from: 'a', to: 'b' }] }, 'Dibujé un diagrama'],
  [{ type: 'quadrant', points: [{ label: 'Leer', x: 0.2, y: 0.8 }, { label: 'Correr', x: 0.7, y: 0.4 }] }, 'Dibujé un cuadrante'],
  [{ type: 'facts', title: 'Faro de Marta', facts: [{ label: 'Altura', value: '32 m' }, { label: 'Luz', value: 'cada 5 s' }] }, 'Te mostré una ficha'],
  [{ type: 'weather', place: 'Cádiz', days: [{ date: '2026-11-24', sky: 'sun', high: 19 }] }, 'Te mostré el tiempo'],
  [{ type: 'route', stops: [{ title: 'Casa', by: 'train' }, { title: 'Sevilla' }] }, 'Te mostré el trayecto'],
  [{ type: 'kpi', items: [{ label: 'Ventas', value: 120 }] }, 'Te preparé unas cifras'],
  [{ type: 'table', columns: ['Producto', 'Precio'], rows: [['Té', 3]] }, 'Preparé una tabla'],
  [{ type: 'bar', labels: ['Ene', 'Feb'], series: [{ name: 'Ventas', values: [1, 2] }] }, 'Preparé una gráfica'],
  [{ type: 'gauge', value: 62, max: 100 }, 'Preparé una gráfica'],
]

test('each piece says what it is, in the step and in the line over the answer; only a chart is «una gráfica»', () => {
  for (const [piece, line] of PIECES) {
    const turn = drawn('show_chart', { charts: [piece] })
    assert.ok(turn[1]!.visual, `the server drew ${piece.type}`)
    assert.equal(said(turn), line, String(piece.type))
    assert.equal(stepTitle(turn), line, String(piece.type))
    if (!['bar', 'gauge'].includes(String(piece.type))) assert.doesNotMatch(line, /gráfica/, String(piece.type))
  }
})

test('the names the server reads a piece by are the names the line reads it by, while it is on its way', () => {
  // No result yet: what the model wrote, under the names and keys the server takes (shared/visual-types.ts).
  const onItsWay = (piece: Record<string, unknown>) => describeStep({ id: 'x', name: 'show_chart', args: { charts: [piece] }, pending: true }, new Map()).title
  assert.equal(onItsWay({ tipo: 'Calendario' }), 'Dibujando un calendario')
  assert.equal(onItsWay({ type: 'jerarquía' }), 'Dibujando un esquema')
  assert.equal(onItsWay({ type: 'Línea de tiempo' }), 'Preparando una línea de tiempo')
  assert.equal(onItsWay({ type: 'pros y contras' }), 'Preparando una comparación')
  assert.equal(onItsWay({ kind: 'todo' }), 'Preparando una lista')
  assert.equal(onItsWay({ type: 'pasos', style: 'checkbox' }), 'Preparando una lista')
  assert.equal(onItsWay({ type: 'meteo' }), 'Dibujando el tiempo')
  // A name nobody reads is a chart until the result says.
  assert.equal(onItsWay({ type: 'treemap' }), 'Preparando una gráfica')
  // Refused, it showed her nothing: a step that did not come out, never a piece shown. Its fix, shown, is one.
  const refused = drawn('show_chart', { charts: [{ type: 'calendar', events: [{ date: '2026-02-30', title: 'x' }] }] })
  assert.equal(refused[1]!.visual, undefined)
  assert.equal(said(refused), 'Un paso no salió')
  const fixed = drawn('show_chart', { charts: [PIECES[0]![0]] }, 'k2')
  assert.equal(said([...refused, ...fixed.map((m) => ({ ...m, seq: m.seq + 2 }))]), 'Te mostré un calendario y un paso no salió')
})

test('a gallery is counted by the pictures the result shows, whatever its list was called', () => {
  const four = ['img_a', 'img_b', 'img_c', 'img_d'].map((image) => ({ image }))
  for (const list of ['images', 'imagenes', 'items', 'photos', 'fotos']) {
    assert.equal(said(drawn('show_image', { [list]: four })), 'Te mostré 4 imágenes', `show_image ${list}`)
    assert.equal(said(drawn('show_chart', { charts: [{ type: 'galería', [list]: four }] })), 'Te mostré 4 imágenes', `show_chart ${list}`)
    assert.equal(stepTitle(drawn('show_image', { [list]: four })), 'Te mostré 4 imágenes', `the step, ${list}`)
  }
  // A picture that could not be had is not counted: four were asked for, three were shown.
  assert.equal(said(drawn('show_image', { fotos: four }, 'k1', { fotos: four.slice(0, 3) })), 'Te mostré 3 imágenes')
  // A gallery beside a show_image adds up with it.
  const both = [...drawn('show_image', { image: 'img_e' }, 'k1'), ...drawn('show_chart', { charts: [{ type: 'gallery', photos: four }] }, 'k2')]
  assert.equal(said(both), 'Te mostré 5 imágenes')
})

test('several pieces of one kind add up; pieces of different kinds are a board', () => {
  const bar = (name: string) => ({ type: 'bar', title: name, labels: ['Ene'], series: [{ name, values: [1] }] })
  const three = drawn('show_chart', { title: 'Ventas', charts: [bar('a'), bar('b'), bar('c')] })
  assert.equal(said(three), 'Preparé 3 gráficas')
  assert.equal(stepTitle(three), 'Preparé un tablero de gráficas')
  const [calendar] = PIECES[0]!
  const twoCalendars = [...drawn('show_chart', { charts: [calendar] }, 'k1'), ...drawn('show_chart', { charts: [calendar] }, 'k2')]
  assert.equal(said(twoCalendars), 'Te mostré 2 calendarios')
  const trip = { charts: [PIECES[9]![0], PIECES[10]![0], PIECES[8]![0]] }
  assert.equal(said(drawn('show_chart', trip)), 'Te preparé un tablero')
  assert.equal(said([...drawn('show_chart', trip, 'k1'), ...drawn('show_chart', trip, 'k2')]), 'Te preparé 2 tableros')
})

test('what was shown one after another is said with one verb, the first one\'s', () => {
  const [bar] = PIECES[13]!
  const trip = { charts: [PIECES[9]![0], PIECES[10]![0], PIECES[8]![0]] }
  const two = (a: Message[], b: Message[]) => [...a, ...b.map((m) => ({ ...m, seq: m.seq + 2 }))]
  // A board and then a chart: «te preparé un tablero y una gráfica», never «… y preparé una gráfica».
  assert.equal(said(two(drawn('show_chart', trip, 'k1'), drawn('show_chart', { charts: [bar] }, 'k2'))), 'Te preparé un tablero y una gráfica')
  // Verbs of their own: the first one's, and the things listed.
  assert.equal(said(two(drawn('show_chart', { charts: [PIECES[0]![0]] }, 'k1'), drawn('show_chart', { charts: [PIECES[12]![0]] }, 'k2'))), 'Te mostré un calendario y una tabla')
  // In English the same.
  assert.equal(tIn('en', 'chat.preparoUnosEnlaces'), 'Put together some links', 'a verb before its thing, so it can be shared')
})
