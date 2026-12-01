import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * docs/visual/diseno-visuales.md §2.2–2.3 and §5.1, what the server reads of the new visuals:
 *   - a slide's speaker notes, on every layout, never inside its chart, cut at 600 with a warning;
 *   - `trend` under a metric slide's figure, as on a KPI card (2 to 60 points);
 *   - a deck with a slide that cannot be shown is shown without it (at most one in four, two left at least), and the
 *     model is told which, in its own numbering; what is wrong with the deck itself still stops all of it.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { readBoard, readDeck, LIMITS } = await import('../src/tools/visual-schema.ts')

import type { Issue, Slide } from '../src/tools/visual-schema.ts'

const errors = (issues: Issue[]) => issues.filter((i) => i.severity === 'error')
const warnings = (issues: Issue[]) => issues.filter((i) => i.severity === 'warning')
const bar = { type: 'bar', labels: ['Ene', 'Feb'], series: [{ name: 'Gasto', values: [10, 12] }] }

// ── Notes ──

test('notes: every layout keeps its speaker notes, under any of their names, and a chart never takes them', () => {
  const said = (n: number) => `Nota ${n}: cuenta esto despacio.`
  const r = readDeck({
    title: 'Notas',
    slides: [
      { layout: 'title', title: 'Notas', notes: said(0) },
      { layout: 'section', title: 'Parte 1', notas: said(1) },
      { layout: 'bullets', title: 'Puntos', bullets: ['a'], speakerNotes: said(2) },
      { layout: 'columns', title: 'Dos', left: ['a'], right: ['b'], speaker_notes: said(3) },
      { layout: 'quote', quote: 'Menos, pero mejor.', notes: said(4) },
      { layout: 'metric', metrics: [{ value: 12, label: 'meses' }], notes: said(5) },
      { layout: 'chart', title: 'Con su gráfica', chart: bar, notes: said(6) },
      // The content written on the slide itself, and a chart type as the layout: before, the second gave its notes to the chart.
      { layout: 'timeline', title: 'Hitos', events: [{ date: 'Q1', title: 'Arranque' }], notes: said(7) },
      { layout: 'steps', title: 'Pasos', items: ['Uno', 'Dos'], notas: said(8) },
      { layout: 'progress', title: 'Metas', items: [{ label: 'Ahorro', value: 50, max: 100 }], notas: said(9) },
      { layout: 'agenda', items: ['Uno', 'Dos'], notes: said(10) },
      { layout: 'closing', bullets: ['Llamar'], notes: said(11) },
      { layout: 'choice', title: '¿Cuál?', options: ['A', 'B'], notes: said(12) },
    ],
  })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  const slides = r.value!.deck.slides
  assert.deepEqual(slides.map((s) => s.notes), slides.map((_, n) => said(n)))
  for (const s of slides) if ('chart' in s) assert.doesNotMatch(JSON.stringify(s.chart), /Nota \d/, `the chart of «${s.title}» took the notes`)
  const steps = slides[8]!
  assert.ok(steps.layout === 'steps' && steps.title === 'Pasos' && steps.items.length === 2)
  const prog = slides[9]!
  assert.ok(prog.layout === 'chart' && prog.chart.type === 'progress' && prog.title === 'Metas')
})

// ── A chapter's number ──

test('a section number is a label read whole: «Parte II» and «Capítulo 3» arrive as written; a longer one is cut at a word, never with «…»', () => {
  const numberOf = (n: unknown) => {
    const r = readDeck({ title: 'x', slides: [{ layout: 'title', title: 'x' }, { layout: 'section', title: 'Obra', number: n }] })
    assert.ok(r.value, JSON.stringify(r.issues))
    const s = r.value.deck.slides[1]!
    assert.equal(s.layout, 'section')
    return s.layout === 'section' ? s.number : undefined
  }
  // Before, a number was cut to six characters («Parte…»): wrong as information and broken to look at.
  for (const whole of ['Parte II', 'Capítulo 3', 'Acto primero', 'Día 14 de 20', 'Parte XXIV']) assert.equal(numberOf(whole), whole)
  assert.equal(numberOf(7), '7', 'a number is its digits')
  assert.equal(numberOf('  Parte   II '), 'Parte II', 'its spaces are tidied')
  // Longer than fourteen: cut at the last whole word, or where it is when it is a single one; no ellipsis in any case.
  assert.equal(numberOf('Capítulo 12: El comienzo'), 'Capítulo 12', 'and what hangs at the end of it (a colon) goes with it')
  assert.equal(numberOf('Parte II del segundo tomo'), 'Parte II del')
  assert.equal(numberOf('Extraordinariamente larga'), 'Extraordinaria')
  assert.equal(numberOf('Extraordinariamente'), 'Extraordinaria')
  for (const long of ['Capítulo 12: El comienzo', 'Extraordinariamente larga', 'x'.repeat(60)]) assert.ok(!numberOf(long)!.includes('…') && numberOf(long)!.length <= 14, long)
  for (const none of ['', '   ', undefined, null, {}, []]) assert.equal(numberOf(none), undefined, 'no number, none')
})

test('notes: past 600 characters they are cut and the model is told; a list reads as lines; an empty one is none', () => {
  const long = 'Explica el gráfico con calma. '.repeat(30)
  const r = readDeck({ title: 'x', slides: [{ layout: 'title', title: 'x', notes: long }, { layout: 'section', title: 'y', notes: ['Saluda', 'Presenta el plan'] }, { layout: 'section', title: 'z', notes: '   ' }] })
  assert.ok(r.value, JSON.stringify(r.issues))
  const [first, second, third] = r.value.deck.slides
  assert.ok(first!.notes!.length <= LIMITS.notes && first!.notes!.endsWith('…'))
  assert.ok(warnings(r.issues).some((i) => i.path === 'slides[0].notes' && /Las notas pasan de 600 caracteres; las corté\./.test(i.message)))
  assert.equal(second!.notes, 'Saluda\nPresenta el plan')
  assert.equal(third!.notes, undefined)
  assert.equal(warnings(r.issues).filter((i) => /notas/i.test(i.message)).length, 1)
})

// ── Trend under a slide's figure ──

test('trend: a metric slide keeps 2 to 60 points; one warns and draws none; 61 is an error', () => {
  const deck = (trend: unknown) => readDeck({ title: 'Cifras', slides: [{ layout: 'title', title: 'Cifras' }, { layout: 'metric', metrics: [{ value: 1250, label: 'ventas', trend }, { value: 3, label: 'tiendas' }] }] })
  const ok = deck([1, '2', 3.5, null, 5])
  assert.deepEqual(errors(ok.issues), [])
  const metric = ok.value!.deck.slides[1]!
  assert.ok(metric.layout === 'metric')
  assert.deepEqual(metric.metrics[0]!.trend, [1, 2, 3.5, 5])
  assert.equal(metric.metrics[1]!.trend, undefined)
  // The slide that is one figure, written on the slide itself.
  const single = readDeck({ title: 'x', slides: [{ layout: 'title', title: 'x' }, { layout: 'metric', value: 42, label: 'clientes', sparkline: [40, 41, 42] }] })
  const one = single.value!.deck.slides[1]!
  assert.ok(one.layout === 'metric' && one.metrics[0]!.trend?.length === 3)
  const lone = deck([7])
  assert.ok(lone.value)
  assert.equal((lone.value.deck.slides[1] as Extract<Slide, { layout: 'metric' }>).metrics[0]!.trend, undefined)
  assert.ok(warnings(lone.issues).some((i) => i.path === 'slides[1].metrics[0].trend' && /al menos 2 puntos/.test(i.message)))
  const many = deck(Array.from({ length: LIMITS.trend + 1 }, (_, i) => i))
  assert.equal(many.value, undefined)
  assert.ok(errors(many.issues).some((i) => i.path === 'slides[1].metrics[0].trend' && /61 puntos; el máximo es 60/.test(i.message)))
  // A KPI card reads its line as it always did.
  const kpi = readBoard({ charts: [{ type: 'kpi', items: [{ label: 'Ventas', value: 10, trend: [1, 2] }, { label: 'Otra', value: 2, trend: [1] }] }] })
  const items = kpi.value!.charts[0]!
  assert.ok(items.type === 'kpi' && items.items[0]!.trend?.length === 2 && items.items[1]!.trend === undefined)
})

// ── Decks with holes ──

const good = (i: number) => ({ layout: 'bullets', title: `Lámina ${i + 1}`, bullets: ['uno'] })
const broken = (i: number) => ({ layout: 'chart', title: `Rota ${i + 1}`, chart: { type: 'bar', labels: ['a'] } })
const deckOf = (n: number, brokenAt: number[], extra: Record<string, unknown> = {}) => ({
  title: 'Plan',
  ...extra,
  slides: Array.from({ length: n }, (_, i) => (i === 0 ? { layout: 'title', title: 'Plan' } : brokenAt.includes(i) ? broken(i) : good(i))),
})

test('holes: one broken slide of eight is left out, said first among the warnings, and the other seven are shown', () => {
  const r = readDeck(deckOf(8, [3]))
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  assert.deepEqual(r.leftOut, [3])
  assert.deepEqual(r.value!.deck.slides.map((s) => s.title), ['Plan', 'Lámina 2', 'Lámina 3', 'Lámina 5', 'Lámina 6', 'Lámina 7', 'Lámina 8'])
  const first = warnings(r.issues)[0]!
  assert.equal(first.path, 'slides[3]')
  // Its first error, with where in the slide: what the model needs to write it right.
  assert.match(first.message, /^No se mostró esta diapositiva: chart: Faltan los datos: /)
  assert.equal(r.issues.filter((i) => i.path.startsWith('slides[3]')).length, 1, 'its own issues become that one warning')
})

test('holes: up to one in four, with two left; past that, or too few left, nothing is shown and every error is listed', () => {
  const two = readDeck(deckOf(8, [2, 6]))
  assert.deepEqual(two.leftOut, [2, 6])
  assert.equal(two.value!.deck.slides.length, 6)
  const three = readDeck(deckOf(8, [2, 4, 6]))
  assert.equal(three.value, undefined)
  assert.equal(three.leftOut, undefined)
  assert.deepEqual(errors(three.issues).map((i) => i.path.slice(0, 9)), ['slides[2]', 'slides[4]', 'slides[6]'])
  assert.ok(!three.issues.some((i) => /No se mostró esta diapositiva/.test(i.message)))
  // A short deck may lose one: three slides leave two.
  assert.equal(readDeck(deckOf(3, [2])).value?.deck.slides.length, 2)
  // Two slides would leave one: that is not a deck.
  assert.equal(readDeck(deckOf(2, [1])).value, undefined)
  // A slide that is not an object, or a layout that does not exist, is left out the same way.
  const odd = readDeck({ title: 'x', slides: [{ layout: 'title', title: 'x' }, 'hola', good(2), good(3), { layout: 'confetti', title: 'y' }, good(5), good(6), good(7)] })
  assert.deepEqual(odd.leftOut, [1, 4])
  assert.ok(warnings(odd.issues).some((i) => i.path === 'slides[4]' && /layout: «confetti» no es válido/.test(i.message)))
})

test('holes: what is wrong with the deck itself (no title, over 250 KB) stops all of it; more slides than fit are cut, not refused', () => {
  const untitled = readDeck(deckOf(8, [3], { title: undefined }))
  assert.equal(untitled.value, undefined)
  assert.ok(errors(untitled.issues).some((i) => i.path === 'title'))
  assert.ok(errors(untitled.issues).some((i) => i.path.startsWith('slides[3]')), 'and the slide’s own errors are listed too')
  // Past the limit the first slides are shown, and one that is broken is still left out by itself (its own error stops nothing else).
  const tooMany = readDeck(deckOf(LIMITS.slides + 1, [3]))
  assert.equal(tooMany.value?.deck.slides.length, LIMITS.slides - 1)
  assert.ok(tooMany.issues.some((i) => i.severity === 'fixed' && /diapositivas/.test(i.message)))
  const huge = readDeck({ ...deckOf(8, [3]), padding: 'x'.repeat(LIMITS.bytes) })
  assert.equal(huge.value, undefined)
  assert.ok(errors(huge.issues).some((i) => /KB; el máximo es 250 KB/.test(i.message)))
})

test('holes: a slide with an empty layout is read by its content, not left out', () => {
  const r = readDeck({ title: 'x', slides: [{ layout: 'title', title: 'x' }, { layout: '', title: 'Puntos', bullets: ['uno'] }] })
  assert.deepEqual(errors(r.issues), [])
  assert.equal(r.leftOut, undefined)
  assert.equal(r.value!.deck.slides[1]!.layout, 'bullets')
})

function scene() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-laminas-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const c = app.conversations.create(agent.id)
  const tool = toolsFor(app, agent).find((t) => t.name === 'show_slides')!
  const ctx = { app, agent, conversationId: c.id, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }
  return {
    app,
    tool,
    ctx,
    cleanup: () => {
      app.db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('show_slides: the model reads which slides were not shown, in its own numbering, and why below', async () => {
  const { tool, ctx, cleanup } = scene()
  try {
    const r = await tool.run(deckOf(8, [3, 6]), ctx)
    assert.equal(r.visual?.kind, 'deck')
    const [line, ...rest] = r.content.split('\n')
    assert.match(line!, /^Mostré a tu persona la presentación «Plan» \(6 diapositivas: portada, puntos\)\..* No se mostraron las diapositivas 4 y 7 \(abajo, por qué\)\.$/)
    const below = rest.join('\n')
    assert.match(below, /Avisos[^\n]*\n- slides\[3\]: No se mostró esta diapositiva: chart: Faltan los datos[^\n]+\n- slides\[6\]: No se mostró esta diapositiva: /)
    const one = await tool.run(deckOf(8, [5]), ctx)
    assert.match(one.content.split('\n')[0]!, / No se mostró la diapositiva 6 \(abajo, por qué\)\.$/)
    const whole = await tool.run(deckOf(8, []), ctx)
    assert.doesNotMatch(whole.content, /No se mostr/)
    const refused = await tool.run(deckOf(8, [2, 4, 6]), ctx)
    assert.equal(refused.visual, undefined)
    assert.match(refused.content, /^No se mostró nada: corrige esto y vuelve a llamar a show_slides/)
  } finally {
    cleanup()
  }
})

test('show_slides: a broken choice slide makes no question; the others do, and are named by the model’s own numbers', async () => {
  const { app, tool, ctx, cleanup } = scene()
  try {
    const choice = (title: string, labels: string[]) => ({ layout: 'choice', title, options: labels.map((label) => ({ label, entonces: `Reservo en ${label}` })) })
    const r = await tool.run(
      {
        title: 'Viaje',
        slides: [
          { layout: 'title', title: 'Viaje' },
          broken(1),
          choice('¿Adónde vamos?', ['Lisboa', 'Sevilla']),
          choice('¿Cuándo?', ['Mayo']),
          good(4),
          good(5),
          good(6),
          good(7),
        ],
      },
      ctx,
    )
    assert.equal(r.visual?.kind, 'deck')
    const asks = app.db.all<{ question: string }>('SELECT question FROM asks')
    assert.deepEqual(asks.map((a) => a.question), ['¿Adónde vamos?'])
    // The question is the model's third slide, though it is the second one shown.
    assert.match(r.content, /La diapositiva 3 es tu pregunta ask_/)
    assert.match(r.content, /No se mostraron las diapositivas 2 y 4 \(abajo, por qué\)/)
    assert.match(r.content, /- slides\[3\]: No se mostró esta diapositiva: options: Una diapositiva `choice` necesita de 2 a 4 opciones/)
    const shown = (r.visual as { deck: { slides: Slide[] } }).deck.slides
    assert.deepEqual(shown.map((s) => s.layout), ['title', 'choice', 'bullets', 'bullets', 'bullets', 'bullets'])
  } finally {
    cleanup()
  }
})
