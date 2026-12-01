import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { describeChart, LIMITS, linkCardsOf, readBoard, readDeck } = await import('../src/tools/visual-schema.ts')
const { numberLinks } = await import('../src/tools/visual-media.ts')

import type { DiagramChart, Issue, QuadrantChart, Slide } from '../src/tools/visual-schema.ts'

const errors = (issues: Issue[]) => issues.filter((i) => i.severity === 'error')
const warnings = (issues: Issue[]) => issues.filter((i) => i.severity === 'warning')
const bar = { type: 'bar', labels: ['Ene', 'Feb'], series: [{ name: 'Ventas', values: [12, 18] }] }

// ── Quadrant (2×2 strategic matrix) ────────────────────────────────────────────────────────────────────────────────

test('quadrant: validates 2×2 matrix, quadrant names, midpoints, tones, sizes, and aliases', () => {
  const r = readBoard({
    title: 'Prioridades Q3',
    charts: [
      {
        type: 'matriz2x2',
        title: 'Impacto vs esfuerzo',
        xLabel: 'Esfuerzo',
        yLabel: 'Impacto',
        xMid: 50,
        yMid: 50,
        quadrants: ['Victorias rápidas', 'Apuestas clave', 'Relleno', 'Evitar'],
        points: [
          { label: 'Búsqueda', x: 25, y: 82, detail: '2 semanas', tone: 'good', size: 18 },
          { label: 'Rediseño', x: 78, y: 90, tone: 'accent', size: 30 },
          { label: 'Legacy', x: 80, y: 20, tone: 'bad' },
        ],
      },
    ],
  })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  const q = r.value!.charts[0] as QuadrantChart
  assert.equal(q.type, 'quadrant')
  assert.equal(q.xLabel, 'Esfuerzo')
  assert.equal(q.yLabel, 'Impacto')
  assert.deepEqual(q.quadrants, ['Victorias rápidas', 'Apuestas clave', 'Relleno', 'Evitar'])
  assert.equal(q.points.length, 3)
  assert.deepEqual(q.points[0], { label: 'Búsqueda', x: 25, y: 82, detail: '2 semanas', tone: 'good', size: 18 })
  assert.match(describeChart(q), /cuadrante.*3 puntos/i)

  // Other aliases normalize cleanly (while legacy `matrix`/`matriz` stay on `heatmap`).
  for (const alias of ['quadrant', 'cuadrante', 'matrix2x2', '2x2', 'eisenhower', 'bcg']) {
    const a = readBoard({
      charts: [
        {
          type: alias,
          points: [
            { label: 'A', x: 1, y: 2 },
            { label: 'B', x: 8, y: 9 },
          ],
        },
      ],
    })
    assert.deepEqual(errors(a.issues), [], alias)
    assert.equal(a.value!.charts[0]!.type, 'quadrant', alias)
  }

  // Rejects empty points and out-of-range extreme coordinates / sizes.
  const bad = readBoard({ charts: [{ type: 'quadrant', points: [] }] })
  assert.ok(errors(bad.issues).length > 0)
  assert.equal(bad.value, undefined)

  const extreme = readBoard({
    charts: [
      {
        type: 'quadrant',
        points: [
          { label: 'A', x: -1e308, y: 0 },
          { label: 'B', x: 1e308, y: 100 },
        ],
      },
    ],
  })
  assert.ok(errors(extreme.issues).some((i) => /1e12/.test(i.message)))
  assert.equal(extreme.value, undefined)

  const hugeSize = readBoard({
    charts: [{ type: 'quadrant', points: [{ label: 'A', x: 10, y: 20, size: 1e15 }] }],
  })
  assert.ok(errors(hugeSize.issues).some((i) => /1e12/.test(i.message)))
})

test('calendar: rejects invalid months/non-leap dates and warns on inverted time ranges', () => {
  const r = readBoard({
    charts: [
      {
        type: 'calendar',
        view: 'month',
        start: '2026-99',
        events: [
          { date: '2026-11-16', time: '14:00', end: '10:00', title: 'Rango invertido' },
          { date: '2024-02-29', time: '09:00', end: '10:30', title: 'Bisiesto válido' },
        ],
      },
    ],
  })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  assert.ok(warnings(r.issues).some((i) => i.path === 'charts[0].start'))
  assert.ok(warnings(r.issues).some((i) => /anterior al inicio/.test(i.message)))
  const cal = r.value!.charts[0]!
  assert.equal(cal.type, 'calendar')
  assert.equal(cal.start, undefined, 'invalid start 2026-99 is not kept')
  const inv = cal.events.find((e) => e.title === 'Rango invertido')!
  assert.equal(inv.end, undefined, 'inverted end time stripped')
  const ok = cal.events.find((e) => e.title === 'Bisiesto válido')!
  assert.equal(ok.end, '10:30')

  const badLeap = readBoard({
    charts: [{ type: 'calendar', view: 'agenda', events: [{ date: '2026-02-29', title: 'No existe' }] }],
  })
  assert.ok(errors(badLeap.issues).some((i) => /2026-02-29/.test(i.message)))
  assert.equal(badLeap.value, undefined)
})

test('tree: warns when flat nodes include a disconnected cycle unreachable from root', () => {
  const r = readBoard({
    charts: [
      {
        type: 'tree',
        nodes: [
          { id: 'r', label: 'Raíz' },
          { id: 'a', label: 'Ciclo A', parent: 'b' },
          { id: 'b', label: 'Ciclo B', parent: 'a' },
        ],
      },
    ],
  })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  assert.ok(warnings(r.issues).some((i) => /ciclo desconectado/.test(i.message) && /Ciclo A/.test(i.message)))
})

// ── Diagram (directed architecture / process / workflow graph) ─────────────────────────────────────────────────────

test('diagram: validates typed shapes, groups, labeled/dashed edges, cycles, and aliases', () => {
  const r = readBoard({
    title: 'Arquitectura',
    charts: [
      {
        type: 'arquitectura',
        title: 'Flujo de pedidos',
        direction: 'TD',
        nodes: [
          { id: 'client', label: 'App móvil', subtitle: 'iOS / Web', group: 'Cliente', shape: 'pill', tone: 'accent' },
          { id: 'api', label: 'API Gateway', group: 'Servidor', shape: 'box', tone: 'good' },
          { id: 'check', label: '¿Válido?', shape: 'diamond', tone: 'warning' },
          { id: 'db', label: 'SQLite', group: 'Servidor', shape: 'circle' },
        ],
        edges: [
          { from: 'client', to: 'api', label: 'HTTPS' },
          { from: 'api', to: 'check' },
          { from: 'check', to: 'db', label: 'sí' },
          { from: 'check', to: 'client', label: 'reintentar', dashed: true }, // cycle allowed
          { from: 'api', to: 'api' }, // self-loop warned & dropped
        ],
      },
    ],
  })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  assert.ok(warnings(r.issues).some((i) => /apunta a sí mismo/.test(i.message)))
  const d = r.value!.charts[0] as DiagramChart
  assert.equal(d.type, 'diagram')
  assert.equal(d.direction, 'TD')
  assert.equal(d.nodes.length, 4)
  assert.deepEqual(
    d.nodes.map((n) => n.shape ?? 'box'),
    ['pill', 'box', 'diamond', 'circle'],
  )
  assert.equal(d.edges.length, 4, 'keeps feedback cycle, drops self-loop')
  assert.equal(d.edges[3]!.dashed, true)
  assert.match(describeChart(d), /diagrama.*4 nodos.*4 conexiones/i)

  // Unknown target node reports a helpful error telling the model which node is missing.
  const dangling = readBoard({
    charts: [
      {
        type: 'diagram',
        nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
        edges: [{ from: 'a', to: 'missing' }],
      },
    ],
  })
  assert.ok(errors(dangling.issues).some((i) => /missing/.test(i.message)))

  // Aliases normalize to diagram.
  for (const alias of ['diagram', 'diagrama', 'flowchart', 'flujograma', 'architecture', 'workflow', 'grafo']) {
    const a = readBoard({
      charts: [
        {
          type: alias,
          nodes: [
            { id: 'a', label: 'Inicio' },
            { id: 'b', label: 'Fin' },
          ],
          edges: [{ from: 'a', to: 'b' }],
        },
      ],
    })
    assert.deepEqual(errors(a.issues), [], alias)
    assert.equal(a.value!.charts[0]!.type, 'diagram', alias)
  }

  // Rejects empty nodes.
  const tiny = readBoard({ charts: [{ type: 'diagram', nodes: [], edges: [] }] })
  assert.ok(errors(tiny.issues).length > 0)
  assert.equal(tiny.value, undefined)
})

test('tree: mind-map and org-chart aliases normalize to tree', () => {
  for (const alias of ['tree', 'mindmap', 'mapamental', 'mapa mental', 'organigrama', 'orgchart', 'jerarquia']) {
    const r = readBoard({
      charts: [{ type: alias, root: { label: 'Dirección', children: [{ label: 'Producto' }, { label: 'Diseño' }] } }],
    })
    assert.deepEqual(errors(r.issues), [], alias)
    assert.equal(r.value!.charts[0]!.type, 'tree', alias)
  }
})

// ── New slide layouts: split, cards, steps, versus, callout, gallery, links ────────────────────────────────────────

test('show_slides: accepts all 7 new editorial layouts cleanly with backward-compatible fallbacks', () => {
  const r = readDeck({
    title: 'Propuesta Q4',
    slides: [
      {
        layout: 'split',
        title: 'Ventas del semestre',
        side: 'left',
        text: 'Crecimiento sostenido en **febrero**.',
        metrics: [{ label: 'Total', value: 30, format: 'currency', currency: 'EUR', delta: 0.5, deltaFormat: 'percent' }],
        bullets: ['Más pedidos recurrentes', 'Menor abandono'],
        chart: bar,
        takeaway: 'Mantener el ritmo en marzo.',
      },
      {
        layout: 'split',
        title: 'Vista del local',
        side: 'right',
        image: 'img_fachada1',
        caption: 'Esquina sur',
        bullets: ['Luz natural todo el día'],
      },
      {
        layout: 'cards',
        title: 'Tres pilares',
        items: [
          { title: 'Velocidad', badge: 'CORE', value: '99.9%', detail: 'Respuesta instantánea', tone: 'good' },
          { title: 'Claridad', subtitle: 'Sin ruido', bullets: ['Papel y tinta', 'Datos a un toque'], tone: 'accent' },
          { title: 'Riesgo', value: 2, detail: 'Dependencias externas', tone: 'warning' },
        ],
        takeaway: 'Priorizamos claridad.',
      },
      {
        layout: 'steps',
        title: 'Plan de despliegue',
        style: 'track',
        items: [
          { title: 'Diseño', status: 'done', date: 'Sem 1', detail: 'Bocetos aprobados' },
          { title: 'Piloto', status: 'doing', date: 'Sem 2' },
          { title: 'Lanzamiento', status: 'todo', date: 'Sem 3' },
        ],
        takeaway: 'Listo antes de fin de mes.',
      },
      {
        layout: 'versus',
        title: 'Antes vs después',
        left: { heading: 'Antes', badge: 'ACTUAL', metric: '42 min', text: 'Proceso manual', bullets: ['3 hojas distintas'] },
        right: { heading: 'Después', badge: 'PROPUESTA', metric: '6 min', bullets: ['Un solo paso'], highlight: true },
        verdict: 'Ahorra 36 minutos por cierre.',
      },
      {
        layout: 'callout',
        kicker: 'TESIS',
        title: 'Menos paneles, mejores decisiones',
        body: 'Cada lámina responde una sola pregunta con datos verificables.',
        tone: 'accent',
        metrics: [{ label: 'Ahorro', value: 6, unit: 'h/sem' }],
        source: 'Auditoría interna',
      },
      {
        layout: 'gallery',
        title: 'Referencias visuales',
        images: [
          { image: 'img_ref1', caption: 'Papel cálido' },
          { image: 'img_ref2', caption: 'Tinta y luz' },
        ],
        takeaway: 'Estética editorial coherente.',
      },
      {
        layout: 'links',
        title: 'Fuentes consultadas',
        items: [
          { url: 'https://example.org/informe', title: 'Informe anual', note: 'Resumen ejecutivo' },
          { url: 'https://example.org/datos', title: 'Serie histórica' },
        ],
      },
    ],
  })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  const slides = r.value!.deck.slides
  assert.deepEqual(
    slides.map((s) => s.layout),
    ['split', 'split', 'cards', 'steps', 'versus', 'callout', 'gallery', 'links'],
  )

  // Verify split narrowing arms preserve chart vs image cleanly.
  const splitChart = slides[0] as Extract<Slide, { layout: 'split'; chart: unknown }>
  const splitImg = slides[1] as Extract<Slide, { layout: 'split'; image: string }>
  assert.equal(splitChart.side, 'left')
  assert.equal(splitChart.chart.type, 'bar')
  assert.equal(splitImg.image, 'img_fachada1')
  assert.equal(splitImg.side, 'right')

  // Verify linkCardsOf + numberLinks cover layout:'links' slides too!
  const cards = linkCardsOf(r.value!)
  assert.equal(cards.length, 2)
  numberLinks(r.value!)
  assert.deepEqual(
    cards.map((c) => c.ref),
    [0, 1],
  )

  // Backward-compatible fallbacks: old `split` with left/right -> `columns`, old `versus` with options -> `comparison`.
  const compat = readDeck({
    title: 'Compat',
    slides: [
      { layout: 'split', title: 'Dos columnas', left: ['A'], right: ['B'] },
      { layout: 'versus', title: 'Opciones', options: [{ name: 'A', pros: ['Rápido'] }, { name: 'B', pros: ['Barato'] }] },
    ],
  })
  assert.deepEqual(errors(compat.issues), [], JSON.stringify(compat.issues))
  assert.deepEqual(
    compat.value!.deck.slides.map((s) => s.layout),
    ['columns', 'comparison'],
  )
})

// ── Single interactive choice slide deck ───────────────────────────────────────────────────────────────────────────

test('show_slides: single choice slide deck produces zero warnings and preserves option details', () => {
  const r = readDeck({
    title: '¿Cómo prefieres seguir?',
    slides: [
      {
        layout: 'choice',
        title: '¿Qué enfoque prefieres para el informe?',
        subtitle: 'Puedes elegir una opción o decirme otro matiz.',
        options: [
          { id: 'resumen', label: 'Resumen ejecutivo', detail: '3 láminas directas con cifras clave', recommended: true },
          { id: 'detalle', label: 'Análisis completo', detail: 'Con comparativa y cronograma paso a paso' },
        ],
      },
    ],
  })
  assert.deepEqual(errors(r.issues), [])
  assert.deepEqual(warnings(r.issues), [])
  const ch = r.value!.deck.slides[0]!
  assert.equal(ch.layout, 'choice')
  assert.equal(ch.options.length, 2)
  assert.equal(ch.options[0]!.detail, '3 láminas directas con cifras clave')
  assert.equal(ch.options[0]!.recommended, true)
})

// ── Tool descriptions stay concise and advertise the new types and choice slides ──────────────────────────────────

test('visual tools advertise quadrant, diagram, new slide layouts, and interactive choice slides concisely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-c12-'))
  const app = new App({ dataDir: dir })
  try {
    const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as never)
    const tools = toolsFor(app, agent)
    const chartTool = tools.find((t) => t.name === 'show_chart')!
    const slidesTool = tools.find((t) => t.name === 'show_slides')!
    assert.ok(chartTool && slidesTool)
    assert.match(chartTool.description, /\bquadrant\b/)
    assert.match(chartTool.description, /\bdiagram\b/)
    for (const layout of ['split', 'cards', 'steps', 'versus', 'callout', 'gallery', 'links', 'choice']) {
      assert.match(slidesTool.description, new RegExp(`\\b${layout}\\b`), `show_slides mentions ${layout}`)
    }
    assert.ok(LIMITS.quadrantPoints >= 20 && LIMITS.diagramNodes >= 16)
  } finally {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
