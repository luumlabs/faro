import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpuNow } from './support/wait.ts'

process.env.FARO_SECRETS = 'file'

const { readBoard, readDeck, readShowImage, LIMITS, issueText } = await import('../src/tools/visual-schema.ts')

/*
 * What a visual that has more than the screen can draw does: the limits stay (a tree of 120 nodes, a diagram of 32…),
 * but what fits is shown and the model is told what was left out, in the same result («Lo corregí al mostrarlo»),
 * instead of nothing being shown at all. A visual of over 250 KB, which no cut would make sense of, is still refused.
 * Whatever is given — hostile or not — is read without throwing and in linear time.
 */

const fixed = (r: { issues: { severity: string; path: string; message: string }[] }) => r.issues.filter((i) => i.severity === 'fixed')
const board = (chart: unknown) => readBoard({ charts: [chart] })

function treeNodes(n: { children: unknown[] }): number {
  return 1 + (n.children as { children: unknown[] }[]).reduce((sum, c) => sum + treeNodes(c), 0)
}
function treeDepth(n: { children: unknown[] }): number {
  return 1 + Math.max(0, ...(n.children as { children: unknown[] }[]).map(treeDepth))
}

// ── Trees ────────────────────────────────────────────────────────────────────────────────────────────────

test('a tree of more nodes than fit is shown by levels up to the limit, and the model is told how many were left out', () => {
  const root = { label: 'Dirección', children: Array.from({ length: 10 }, (_, i) => ({ label: `Área ${i}`, children: Array.from({ length: 12 }, (_, j) => ({ label: `Equipo ${i}.${j}` })) })) }
  const r = board({ type: 'tree', root })
  assert.ok(r.value, issueText(r.issues, 'error'))
  const tree = (r.value.charts[0] as any).root
  assert.equal(treeNodes(tree), LIMITS.treeNodes, `exactly ${LIMITS.treeNodes} nodes of the 131 are drawn`)
  assert.equal(tree.children.length, 10, 'every area of the first level is kept: the cut goes from the bottom, by levels')
  assert.ok(fixed(r).some((i) => /131 nodos/.test(i.message) && new RegExp(String(LIMITS.treeNodes)).test(i.message)), JSON.stringify(r.issues))
})

test('a tree deeper than fits shows its first levels and says so', () => {
  let node: any = { label: 'Hoja' }
  for (let i = 8; i > 0; i--) node = { label: `Nivel ${i}`, children: [node] }
  const r = board({ type: 'tree', root: node })
  assert.ok(r.value, issueText(r.issues, 'error'))
  assert.equal(treeDepth((r.value.charts[0] as any).root), LIMITS.treeDepth)
  assert.ok(fixed(r).some((i) => new RegExp(`${LIMITS.treeDepth} niveles`).test(i.message)))
})

test('a tree that fits is read as it was, with nothing said', () => {
  const r = board({ type: 'tree', root: { label: 'Dirección', children: [{ label: 'Ventas' }, { label: 'Producto' }] } })
  assert.deepEqual(r.issues, [])
  assert.equal(treeNodes((r.value!.charts[0] as any).root), 3)
})

// ── Diagrams ─────────────────────────────────────────────────────────────────────────────────────────────

test('a diagram of more nodes than fit shows the first ones and the connections between them', () => {
  const nodes = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, label: `Paso ${i}` }))
  const edges = Array.from({ length: 39 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` }))
  const r = board({ type: 'diagram', nodes, edges })
  assert.ok(r.value, issueText(r.issues, 'error'))
  const diagram = r.value.charts[0] as any
  assert.equal(diagram.nodes.length, LIMITS.diagramNodes)
  assert.equal(diagram.edges.length, LIMITS.diagramNodes - 1, 'only the connections whose two ends are drawn')
  assert.ok(diagram.edges.every((e: { from: string; to: string }) => diagram.nodes.some((n: { id: string }) => n.id === e.from) && diagram.nodes.some((n: { id: string }) => n.id === e.to)))
  assert.ok(fixed(r).some((i) => /40 nodos/.test(i.message)))
})

test('a diagram of more connections than fit shows the first ones', () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({ id: `n${i}`, label: `Paso ${i}` }))
  const edges = Array.from({ length: 70 }, (_, i) => ({ from: `n${i % 12}`, to: `n${(i * 7 + 3) % 12 === i % 12 ? (i + 1) % 12 : (i * 7 + 3) % 12}` }))
  const r = board({ type: 'diagram', nodes, edges })
  assert.ok(r.value, issueText(r.issues, 'error'))
  assert.equal((r.value.charts[0] as any).edges.length, LIMITS.diagramEdges)
  assert.ok(fixed(r).some((i) => /70 conexiones/.test(i.message)))
})

// ── Quadrants, calendars, galleries, links, files, cards, slides and boards ──────────────────────────────

test('a quadrant of more points than fit shows the first ones', () => {
  const r = board({ type: 'quadrant', points: Array.from({ length: 55 }, (_, i) => ({ label: `Idea ${i}`, x: i, y: 100 - i })) })
  assert.ok(r.value, issueText(r.issues, 'error'))
  assert.equal((r.value.charts[0] as any).points.length, LIMITS.quadrantPoints)
  assert.ok(fixed(r).some((i) => /55 puntos/.test(i.message)))
})

test('a calendar of more events than fit shows the earliest ones', () => {
  const events = Array.from({ length: 230 }, (_, i) => ({ date: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`, title: `Cita ${i}` }))
  const r = board({ type: 'calendar', view: 'agenda', events })
  assert.ok(r.value, issueText(r.issues, 'error'))
  const shown = (r.value.charts[0] as any).events as { date: string }[]
  assert.equal(shown.length, LIMITS.calendarEvents)
  assert.deepEqual(shown.map((e) => e.date), [...shown.map((e) => e.date)].sort(), 'in date order')
  const dates = events.map((e) => e.date).sort()
  assert.ok(shown.at(-1)!.date <= dates[LIMITS.calendarEvents]!, 'what is left out is the latest')
  assert.ok(fixed(r).some((i) => /230 eventos/.test(i.message)))
})

test('a gallery, a list of links and a list of files over their limits show the first ones', () => {
  const gallery = board({ type: 'gallery', images: Array.from({ length: LIMITS.gallery + 3 }, (_, i) => ({ image: `img_${'a'.repeat(6)}${i}` })) })
  assert.ok(gallery.value, issueText(gallery.issues, 'error'))
  assert.equal((gallery.value.charts[0] as any).images.length, LIMITS.gallery)
  assert.ok(fixed(gallery).some((i) => new RegExp(`${LIMITS.gallery + 3} imágenes`).test(i.message)))

  const links = board({ type: 'links', items: Array.from({ length: LIMITS.links + 2 }, (_, i) => ({ url: `https://sitio${i}.example/nota` })) })
  assert.ok(links.value, issueText(links.issues, 'error'))
  assert.equal((links.value.charts[0] as any).items.length, LIMITS.links)
  assert.ok(fixed(links).some((i) => new RegExp(`${LIMITS.links + 2} enlaces`).test(i.message)))

  const files = board({ type: 'files', items: Array.from({ length: LIMITS.files + 2 }, (_, i) => ({ path: `~/Documents/doc${i}.pdf` })) })
  assert.ok(files.value, issueText(files.issues, 'error'))
  assert.equal((files.value.charts[0] as any).items.length, LIMITS.files)
  assert.ok(fixed(files).some((i) => new RegExp(`${LIMITS.files + 2} archivos`).test(i.message)))

  const show = readShowImage({ mode: 'proof', images: Array.from({ length: LIMITS.gallery + 1 }, (_, i) => ({ image: `img_${'b'.repeat(6)}${i}` })) })
  assert.ok(show.value && fixed(show).length === 1)
})

test('a board of more pieces than fit, a deck of more slides, and a cards slide of more cards show the first ones', () => {
  const pieces = readBoard({ charts: Array.from({ length: LIMITS.charts + 2 }, (_, i) => ({ type: 'bar', title: `Pieza ${i}`, labels: ['a', 'b'], series: [{ name: 'S', values: [1, 2] }] })) })
  assert.ok(pieces.value, issueText(pieces.issues, 'error'))
  assert.equal(pieces.value.charts.length, LIMITS.charts)
  assert.ok(fixed(pieces).some((i) => new RegExp(`${LIMITS.charts + 2} gráficas`).test(i.message)))

  const deck = readDeck({ title: 'Largo', slides: [{ layout: 'title', title: 'Portada' }, ...Array.from({ length: LIMITS.slides + 4 }, (_, i) => ({ layout: 'section', title: `Sección ${i}` }))] })
  assert.ok(deck.value, issueText(deck.issues, 'error'))
  assert.equal(deck.value.deck.slides.length, LIMITS.slides)
  assert.ok(fixed(deck).some((i) => new RegExp(`${LIMITS.slides + 5} diapositivas`).test(i.message)))

  const cards = readDeck({ title: 'Tarjetas', slides: [{ layout: 'title', title: 'Portada' }, { layout: 'cards', items: Array.from({ length: LIMITS.slideCards + 2 }, (_, i) => ({ title: `Tarjeta ${i}` })) }, { layout: 'section', title: 'Fin' }] })
  assert.ok(cards.value, issueText(cards.issues, 'error'))
  assert.equal((cards.value.deck.slides[1] as any).items.length, LIMITS.slideCards)
  assert.ok(fixed(cards).some((i) => new RegExp(`${LIMITS.slideCards + 2} tarjetas`).test(i.message)))
})

test('what no cut makes sense of is still refused: a visual over 250 KB, and a list with nothing in it', () => {
  const huge = readBoard({ charts: [{ type: 'tree', root: { label: 'x', children: [{ label: 'y' }] }, padding: 'x'.repeat(LIMITS.bytes) }] })
  assert.equal(huge.value, undefined)
  assert.match(issueText(huge.issues, 'error'), /KB; el máximo es 250 KB/)
  assert.equal(board({ type: 'quadrant', points: [] }).value, undefined)
  assert.equal(board({ type: 'diagram', nodes: [], edges: [] }).value, undefined)
})

// ── Hostile input ────────────────────────────────────────────────────────────────────────────────────────

let seed = 123456789
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!
const KEYS = ['label', 'name', 'title', 'children', 'items', 'root', 'nodes', 'edges', 'from', 'to', 'id', 'parent', 'points', 'x', 'y', 'size', 'events', 'date', 'time', 'end', 'view', 'start', 'images', 'image', 'path', 'mode', 'quadrants', 'direction', 'shape', 'group', 'tone', 'detail', 'highlights', 'readMinutes', 'url', 'quote', 'options', 'then', 'layout', 'chart', 'type', 'left', 'right', 'bullets', 'metrics', 'value', 'status']
const STRS = ['', 'a', '2026-02-30', '2026-11-23', '09:30', '25:99', 'LR', 'TD', 'good', 'proof', 'compare', 'screen', 'screen:mac', '/etc/passwd', '~/x.png', '../x', 'https://a.example/x', 'img_abc', 'last', 'x'.repeat(5000), '1e999', '-0', 'NaN', '[]', '{"a":1}', '‮', 'null', '__proto__', 'constructor']
function value(depth: number): unknown {
  const r = rnd()
  if (depth <= 0 || r < 0.35) return pick([() => pick(STRS), () => Math.floor(rnd() * 1e6) - 5e5, () => rnd() * 1e13, () => null, () => true, () => Infinity, () => -1e308])()
  if (r < 0.6) return Array.from({ length: Math.floor(rnd() * 6) }, () => value(depth - 1))
  const o: Record<string, unknown> = {}
  for (let i = 0, n = Math.floor(rnd() * 7); i < n; i++) o[pick(KEYS)] = value(depth - 1)
  return o
}
const TYPES = ['tree', 'calendar', 'quadrant', 'diagram', 'gallery', 'links', 'files', 'bar', 'table', 'flow', 'kpi', 'timeline', 'steps']
const LAYOUTS = ['title', 'split', 'cards', 'steps', 'versus', 'callout', 'gallery', 'links', 'choice', 'image', 'chart']

test('30,000 hostile payloads never throw and each reader uses less than 250 ms of CPU time', () => {
  let worst = 0
  const thrown: string[] = []
  for (let i = 0; i < 30_000; i++) {
    const kind = i % 3
    const body = { ...(value(4) as object), type: pick(TYPES) }
    const payload = kind === 0 ? { charts: [body] } : kind === 1 ? { title: 't', slides: [{ layout: pick(LAYOUTS), ...(value(3) as object) }, { layout: pick(LAYOUTS), ...(value(3) as object) }, { layout: 'title', title: 'x' }] } : { ...(value(3) as object), images: value(3) }
    const t0 = cpuNow()
    try {
      if (kind === 0) readBoard(payload)
      else if (kind === 1) readDeck(payload)
      else readShowImage(payload)
    } catch (e: any) {
      if (thrown.length < 5) thrown.push(`${e?.message}\n${JSON.stringify(payload).slice(0, 300)}`)
    }
    worst = Math.max(worst, cpuNow() - t0)
  }
  assert.deepEqual(thrown, [], 'the readers report issues, they never throw')
  assert.ok(worst < 250, `slowest reader used ${worst} ms of CPU time`)
})

test('the biggest a visual may be (250 KB) is cut and read in linear time, whatever its shape', () => {
  const chain = Array.from({ length: 4000 }, (_, i) => ({ id: `n${i}`, label: `Nodo ${i}`, parent: i === 0 ? undefined : `n${i - 1}` }))
  const wide = { root: { label: 'r', children: Array.from({ length: 6000 }, (_, i) => ({ label: `h${i}` })) } }
  const edges = Array.from({ length: 7000 }, (_, i) => ({ from: `a${i}`, to: `b${i}` }))
  const events = Array.from({ length: 6000 }, (_, i) => ({ date: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`, title: 't' }))
  const cases: [string, unknown, (chart: any) => void][] = [
    ['a tree that is a chain of 4000', { type: 'tree', nodes: chain }, (c) => assert.equal(treeDepth(c.root), LIMITS.treeDepth)],
    ['a tree with 6000 children', { type: 'tree', ...wide }, (c) => assert.equal(treeNodes(c.root), LIMITS.treeNodes)],
    ['a diagram of 7000 connections', { type: 'diagram', edges }, (c) => assert.ok(c.nodes.length === LIMITS.diagramNodes && c.edges.length <= LIMITS.diagramEdges)],
    ['a calendar of 6000 events', { type: 'calendar', view: 'month', events }, (c) => assert.equal(c.events.length, LIMITS.calendarEvents)],
    ['a quadrant of 6000 points', { type: 'quadrant', points: Array.from({ length: 6000 }, (_, i) => ({ label: `p${i}`, x: i, y: i })) }, (c) => assert.equal(c.points.length, LIMITS.quadrantPoints)],
  ]
  for (const [name, chart, check] of cases) {
    const bytes = JSON.stringify(chart).length
    assert.ok(bytes < LIMITS.bytes, `${name} is ${bytes} bytes: under the ceiling, so it is cut, not refused`)
    const t0 = cpuNow()
    const r = board(chart)
    const ms = cpuNow() - t0
    assert.ok(ms < 250, `${name} used ${ms} ms of CPU time`)
    assert.ok(r.value, `${name}: ${issueText(r.issues, 'error')}`)
    check(r.value.charts[0])
  }
})
