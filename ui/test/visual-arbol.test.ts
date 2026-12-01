import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { treeHits } from '../src/components/chat/visual/chart-hits.ts'
import { textWidth } from '../src/components/chat/visual/geometry.ts'
import { layoutTree, TREE, type TreeLayout } from '../src/components/chat/visual/tree.ts'
import type { Tone, TreeChart, TreeNode } from '../src/components/chat/visual/types.ts'
import { html, load } from './support/render.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * The tree (components/chat/visual/tree.ts, chat/plot/Tree.tsx), by what is seen of it:
 *   - what branches is a blot of wash with a pen's outline; what ends a branch is a name on a short line of ink, with no
 *     box (and a stroke of wash under it only when she gave it a tone); the root is no box either: its name in serif as a
 *     title, with the brush of a title under it; a wash means a tone she gave and nothing else (every other branch is the
 *     same faint sea, none told from the next by its place);
 *   - top-down for a small org chart on a wide sheet, in columns while each has room for its names, an outline hung from
 *     a thread on a phone or when it is deep;
 *   - a name takes two lines before it is cut, nothing is smaller than 11 px, nothing leaves the sheet or lies on another,
 *     and every node can be touched (44 pt) and lit;
 *   - the drawing is made of paths and text: no box, no filter, no colour of its own (the sheet's tokens colour it).
 */

const n = (label: string, children: TreeNode[] = [], more: Partial<TreeNode> = {}): TreeNode => ({ label, children, ...more })

/** The viaje a Tenerife of the spec: six levels, one name that needs two lines, a tone on a branch and on a leaf. */
const DEEP: TreeChart = {
  type: 'tree',
  root: n('Viaje a Tenerife', [
    n('Antes de salir', [n('Papeles', [n('Pasaporte', [n('Cita en la comisaría', [n('Pedir hora por internet')])], { tone: 'warning', subtitle: 'caduca en marzo' }), n('Seguro de viaje')]), n('Maleta', [n('Ropa de abrigo'), n('Cargadores')])]),
    n('Allí', [n('Alojamiento', [n('Casa en La Laguna', [], { tone: 'good' }), n('Coche de alquiler')]), n('Planes', [n('Subida al Teide'), n('Cena en el puerto con Lucía y Leo')])]),
    n('Al volver', [n('Repartir los gastos')]),
  ], { subtitle: '5 días en diciembre' }),
}

/** An association with six areas, three levels: a mind map where a column of names fits, an outline where it does not. */
const AREAS: TreeChart = {
  type: 'tree',
  root: n('Gaceta del Puerto', [
    n('Redacción', [n('Sucesos'), n('Cultura'), n('Deportes')], { subtitle: 'Leo' }),
    n('Fotografía', [n('Archivo'), n('Reportajes')], { subtitle: 'Lucía' }),
    n('Diseño', [n('Portada'), n('Maquetación'), n('Ilustración')]),
    n('Publicidad', [n('Comercios'), n('Anuncios clasificados')], { tone: 'warning', subtitle: 'Ana' }),
    n('Distribución', [n('Reparto en el puerto'), n('Suscripciones')]),
    n('Administración', [n('Cuentas'), n('Subvenciones y ayudas')], { tone: 'good' }),
  ], { subtitle: 'Marta Quintana' }),
}

/** A small org chart: the one that is drawn top-down on a wide sheet. */
const SMALL: TreeChart = {
  type: 'tree',
  root: n('Faro', [n('Rumbo', [n('Vuelos'), n('Hoteles')], { subtitle: 'Viajes' }), n('Cuentas', [n('Recibos'), n('Ahorro')], { subtitle: 'Finanzas' }), n('Casa', [], { subtitle: 'Recados' })], { subtitle: 'Tu agente principal' }),
}

type Box = { x: number; y: number; w: number; h: number }
const overlap = (a: Box, b: Box) => a.x < b.x + b.w - 0.5 && a.x + a.w > b.x + 0.5 && a.y < b.y + b.h - 0.5 && a.y + a.h > b.y + 0.5

/** Everything that must hold of a laid-out tree, whatever it is. */
function holds(L: TreeLayout, what: string) {
  const { W, H } = L
  for (const nd of L.nodes) {
    assert.ok(nd.x >= 0 && nd.x + nd.w <= W + 0.5 && nd.y >= 0 && nd.y + nd.h <= H + 0.5, `${what}: «${nd.label}» is outside the sheet (${nd.x},${nd.y} ${nd.w}×${nd.h} in ${W}×${H})`)
    assert.ok(nd.lines.length >= 1 && nd.lines.length <= 2 && nd.subLines.length <= 2, `${what}: «${nd.label}» in ${nd.lines.length} + ${nd.subLines.length} lines`)
    // Each line of its words is written inside its own box, and inside what holds them.
    const size = nd.kind === 'root' ? TREE.root : TREE.label
    for (const [k, line] of nd.lines.entries()) {
      assert.ok(nd.base[k]! > nd.y && nd.base[k]! < nd.y + nd.h, `${what}: line ${k} of «${nd.label}» is outside its box`)
      assert.ok(textWidth(line, size) <= nd.w + 1, `${what}: «${line}» (${Math.round(textWidth(line, size))}px) is wider than its ${nd.w}px box`)
    }
    for (const [k, line] of nd.subLines.entries()) {
      assert.ok(nd.subBase[k]! > nd.y && nd.subBase[k]! < nd.y + nd.h + 2, `${what}: the subtitle of «${nd.label}» is outside its box`)
      assert.ok(textWidth(line, TREE.sub) <= nd.w + 1, `${what}: the subtitle «${line}» is wider than its box`)
    }
    // Only a leaf has a line of ink, and it stands under its last line of words, inside its box.
    if (nd.kind === 'leaf') {
      assert.ok(nd.rule && nd.rule.y > nd.base.at(-1)! && nd.rule.y < nd.y + nd.h && nd.rule.x0 >= nd.x - 0.5 && nd.rule.x1 <= nd.x + nd.w + 0.5, `${what}: the line of «${nd.label}» is not under its name`)
    } else assert.equal(nd.rule, undefined, `${what}: «${nd.label}» is a blot and has no line`)
    // Only the root has the brush of a title: under its last line of words, no wider than its place, and its subtitle below it.
    if (nd.kind === 'root') {
      assert.ok(nd.brush && nd.brush.y > nd.base.at(-1)! && nd.brush.x >= nd.x - 0.5 && nd.brush.x + nd.brush.w <= nd.x + nd.w + 0.5, `${what}: the brush of the root is not under its name`)
      for (const b of nd.subBase) assert.ok(b - TREE.sub * 0.8 >= nd.brush!.y + nd.brush!.h * 0.9 - 1, `${what}: the subtitle of the root is on its brush`)
    } else assert.equal(nd.brush, undefined, `${what}: «${nd.label}» is not a title and has no brush`)
  }
  for (const a of L.nodes) for (const b of L.nodes) if (a.i < b.i) assert.ok(!overlap(a, b), `${what}: «${a.label}» and «${b.label}» overlap`)
  // Each branch goes from its parent to where its child asks for it.
  for (const e of L.edges) {
    const [from, to] = [L.nodes[e.from]!, L.nodes[e.to]!]
    const pts = (e.d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
    const [ex, ey] = [pts.at(-2)!, pts.at(-1)!]
    assert.ok(Math.hypot(ex - to.ax, ey - to.ay) <= 1.5, `${what}: the branch to «${to.label}» ends at ${ex},${ey}, not at ${to.ax},${to.ay}`)
    assert.ok(Math.hypot(pts[0]! - (from.x + from.w / 2), pts[1]! - from.y) < Math.max(from.w, from.h) + 1, `${what}: the branch to «${to.label}» does not leave «${from.label}»`)
    for (let i = 0; i < pts.length; i += 2) assert.ok(pts[i]! >= -0.5 && pts[i]! <= W + 0.5 && pts[i + 1]! >= -0.5 && pts[i + 1]! <= H + 0.5, `${what}: a branch leaves the sheet`)
  }
}

// ── The three forms ──────────────────────────────────────────────────────────────────────────────────────

test('a small org chart on a wide sheet is top-down; a tree of columns that fit is a mind map; on a phone, or deep, an outline', () => {
  const wide = layoutTree(SMALL, 592)
  assert.equal(wide.dir, 'TD')
  assert.equal(wide.outline, false)
  // The areas of the association: columns on a Mac, and on a phone while each column has room for its names, else an outline.
  const mac = layoutTree(AREAS, 592)
  assert.deepEqual([mac.dir, mac.outline], ['LR', false])
  const phone = layoutTree(AREAS, 350)
  assert.deepEqual([phone.dir, phone.outline], ['LR', false])
  const se = layoutTree(AREAS, 280)
  assert.equal(se.outline, true, 'at 280 px the columns have no room for «Subvenciones»: an outline hung from a thread')
  // Six levels: columns on a Mac, an outline on a phone.
  assert.equal(layoutTree(DEEP, 592).outline, false)
  assert.equal(layoutTree(DEEP, 390).outline, true)
  assert.equal(layoutTree(DEEP, 320).outline, true)
})

test('what branches is a blot, what ends a branch is a name on a line, and the root is the root', () => {
  for (const W of [320, 390, 592]) {
    const L = layoutTree(DEEP, W)
    const kinds = Object.fromEntries(L.nodes.map((nd) => [nd.label, nd.kind]))
    assert.equal(kinds['Viaje a Tenerife'], 'root', `${W}px`)
    for (const branch of ['Antes de salir', 'Papeles', 'Pasaporte', 'Cita en la comisaría', 'Allí', 'Alojamiento', 'Planes', 'Al volver']) assert.equal(kinds[branch], 'branch', `${W}px: ${branch}`)
    for (const leaf of ['Pedir hora por internet', 'Seguro de viaje', 'Ropa de abrigo', 'Cargadores', 'Casa en La Laguna', 'Coche de alquiler', 'Subida al Teide', 'Repartir los gastos']) assert.equal(kinds[leaf], 'leaf', `${W}px: ${leaf}`)
    holds(L, `deep at ${W}`)
  }
  // A tree that is only its root is a blot, as wide as its name wants.
  const lone = layoutTree({ type: 'tree', root: n('Faro', [], { subtitle: 'en tu Mac' }) }, 350)
  assert.equal(lone.nodes[0]!.kind, 'root')
  assert.equal(lone.edges.length, 0)
  holds(lone, 'lone root')
})

// ── Words ────────────────────────────────────────────────────────────────────────────────────────────────

test('a name takes a second line before it is cut, and only the second is ever cut; no letter is under 11 px', () => {
  assert.ok(TREE.label >= 11 && TREE.sub >= 11 && TREE.root >= 11, 'the letters are 12, 11 and 14 px')
  const long = n('Gaceta del Puerto de la Asociación de Vecinos del Barrio Alto', [n('Una hoja con un nombre larguísimo que no cabe en dos líneas de una columna estrecha de teléfono pequeño'), n('Corta')])
  for (const W of [280, 320, 390, 592]) {
    const L = layoutTree({ type: 'tree', root: long }, W)
    for (const nd of L.nodes) {
      assert.ok(nd.lines.length <= 2)
      assert.ok(!nd.lines[0]!.endsWith('…') || nd.lines.length === 1, `${W}px: only the last line is cut («${nd.lines.join(' / ')}»)`)
    }
    const short = L.nodes.find((nd) => nd.label === 'Corta')!
    assert.deepEqual(short.lines, ['Corta'])
    holds(L, `long names at ${W}`)
  }
  // «Cena en el puerto con Lucía y Leo» fits one leaf's room on a phone in one line, or in two, never cut.
  for (const W of [320, 390]) {
    const L = layoutTree(DEEP, W)
    const cena = L.nodes.find((nd) => nd.label.startsWith('Cena'))!
    assert.equal(cena.lines.join(' '), 'Cena en el puerto con Lucía y Leo', `${W}px`)
  }
})

// ── Any tree, any width ──────────────────────────────────────────────────────────────────────────────────

let seed = 20261123
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!
const WORDS = ['Faro', 'viajes', 'Revisar', 'plan', 'Guardar', 'el', 'aviso', 'Esperar', 'hasta', 'mañana', 'resumen', 'Leo', 'Marta', 'Lucía', 'pago', 'cuenta', 'Supercalifragilístico', 'Administración', 'Dirección', 'Subvenciones', 'Sí', 'No']
const TONES: (Tone | undefined)[] = [undefined, undefined, undefined, 'good', 'warning', 'bad', 'accent']

function randomTree(): TreeChart {
  let count = 0
  const make = (depth: number): TreeNode => {
    count++
    const kids = depth < 6 && count < 45 ? Array.from({ length: rnd() < 0.55 ? 0 : 1 + Math.floor(rnd() * 4) }, () => make(depth + 1)) : []
    return n(Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(WORDS)).join(' '), kids, { ...(rnd() < 0.3 ? { subtitle: pick(['uno', 'cada mes', 'solo hoy', 'Marta Quintana']) } : {}), tone: pick(TONES) })
  }
  return { type: 'tree', root: n(pick(WORDS), Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => make(2)), { subtitle: rnd() < 0.4 ? 'la raíz' : undefined }) }
}

test('300 random trees at every width: inside the sheet, nothing over anything, every branch where its child asks, every line inside its box', () => {
  for (let k = 0; k < 300; k++) {
    const chart = randomTree()
    for (const W of [280, 320, 360, 390, 430, 480, 592, 760]) holds(layoutTree(chart, W), `tree ${k} at ${W} (${JSON.stringify(chart).slice(0, 120)})`)
  }
})

test('a tree at the limit (120 names, 6 levels) is laid out and drawn in a blink at every width, its washes over budget given up for plain ones', async () => {
  let count = 0
  const make = (depth: number): TreeNode => {
    count++
    return n(`Nodo ${count} de la rama`, depth < 6 && count < 120 ? Array.from({ length: 3 }, () => make(depth + 1)) : [])
  }
  const chart: TreeChart = { type: 'tree', root: n('Raíz', [make(2), make(2), make(2), make(2)]) }
  const { TreePlot } = await load<{ TreePlot: (p: unknown) => unknown }>('src/chat/plot/Tree.tsx')
  const t0 = cpuNow()
  for (const W of [320, 390, 592, 760]) {
    const L = layoutTree(chart, W)
    assert.ok(L.nodes.length <= 120)
    holds(L, `at the limit ${W}`)
    const svg = html(createElement(TreePlot as never, { L, label: 'Árbol', seed: 3 }))
    assert.match(svg, /^<svg/)
    // Past the budget every blot is a plain wash (the class `fill`), none painted by hand (`pp-body`).
    assert.ok(!svg.includes('pp-body'), `${W}px: 120 names are too many to paint`)
    assert.ok(svg.length < 600_000, `${W}px: the drawing weighs ${svg.length} bytes`)
  }
  const took = cpuNow() - t0
  assert.ok(took < 4000, `four widths took ${Math.round(took)} ms`)
})

// ── Touch and light ──────────────────────────────────────────────────────────────────────────────────────

test('every node can be touched: 44 pt of reach from its box, and between two rows the nearest wins', () => {
  for (const [chart, W] of [[DEEP, 320], [AREAS, 350], [SMALL, 592], [AREAS, 592]] as const) {
    const L = layoutTree(chart, W)
    const frame = treeHits(L)!
    for (const nd of L.nodes) {
      assert.ok(nd.h >= 32, `${W}px: «${nd.label}» is only ${nd.h} px tall`)
      assert.deepEqual(frame.hits.at(nd.cx, nd.cy), { k: 'node', i: nd.i }, `${W}px: the middle of «${nd.label}»`)
      // Three px past the box on either side still counts, and goes to the nearest node: never to one further than this.
      const away = (o: Box, x: number, y: number) => Math.hypot(Math.max(o.x - x, 0, x - (o.x + o.w)), Math.max(o.y - y, 0, y - (o.y + o.h)))
      for (const dy of [-3, nd.h + 3]) {
        const [x, y] = [nd.cx, nd.y + dy]
        const hit = frame.hits.at(x, y)
        assert.ok(hit && hit.k === 'node', `${W}px: 3 px past «${nd.label}» is something`)
        assert.ok(away(L.nodes[hit.i]!, x, y) <= away(nd, x, y) + 1e-9, `${W}px: 3 px past «${nd.label}» went to a node further away`)
      }
    }
    assert.equal(frame.hits.at(-30, -30), undefined)
  }
})

// ── What is drawn ────────────────────────────────────────────────────────────────────────────────────────

/** The elements that carry the class `cls` (a whole class: `pq-axis` is not `pq-axis-name`). */
const tags = (svg: string, cls: string) => [...svg.matchAll(/<[a-z]+ class="([^"]*)"[^>]*>/g)].filter((m) => m[1]!.split(/\s+/).includes(cls)).map((m) => m[0])
const count = (svg: string, cls: string) => tags(svg, cls).length
const dOf = (tag: string) => /\sd="([^"]*)"/.exec(tag)?.[1] ?? ''

test('a branch is a wash with a pen\'s outline, a leaf a name on a line, the root a title with a brush: no box, no filter, no colour of its own, and every word a text node', async () => {
  const { TreePlot } = await load<{ TreePlot: (p: unknown) => unknown }>('src/chat/plot/Tree.tsx')
  for (const [chart, W] of [[DEEP, 320], [AREAS, 350], [SMALL, 592]] as const) {
    const L = layoutTree(chart, W)
    const branches = L.nodes.filter((nd) => nd.kind === 'branch')
    const leaves = L.nodes.filter((nd) => nd.kind === 'leaf')
    const svg = html(createElement(TreePlot as never, { L, label: 'Un árbol', seed: 7 }))
    assert.match(svg, /role="img" aria-label="Un árbol"/)
    assert.equal(count(svg, 'pt-outline'), branches.length, `${W}px: a pen's outline round each branch, and none round the root`)
    assert.equal(count(svg, 'pt-rule'), leaves.length, `${W}px: a line under each leaf`)
    assert.equal(count(svg, 'pt-edge'), L.edges.length, `${W}px: a branch of ink for each edge`)
    // The washes: one for each branch (a blot), a stroke of wash for the leaves she toned, and the brush of the root's title.
    const toned = leaves.filter((nd) => nd.tone).length
    assert.equal(count(svg, 'pt-wash'), branches.length, `${W}px: the root has no wash`)
    assert.equal(count(svg, 'pt-brush'), toned, `${W}px: only a toned leaf has a stroke of wash`)
    assert.equal(count(svg, 'pt-title'), 1, `${W}px: the root has the brush of a title`)
    assert.equal((svg.match(/<text class="pt-root-name"/g) ?? []).length, L.nodes[0]!.lines.length, `${W}px: the root's name is written in serif, as a title`)
    for (const forbidden of ['<rect', '<circle', '<filter', '<image', 'foreignObject', 'rx=']) assert.ok(!svg.includes(forbidden), `${W}px: no ${forbidden}`)
    assert.doesNotMatch(svg, /#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i, `${W}px: no colour of its own`)
    for (const nd of L.nodes) for (const line of [...nd.lines, ...nd.subLines]) assert.ok(svg.includes(`>${line.replace(/&/g, '&amp;')}</text>`), `${W}px: «${line}» is written`)
    // A wash means a tone: the one she gave is the wash it means, loaded; every other branch is the same faint sea, not sand.
    const washes = tags(svg, 'pt-wash')
    branches.forEach((nd, k) => {
      const own = washes[k]!
      if (nd.tone === 'good') assert.match(own, /\bs1\b/)
      if (nd.tone === 'warning') assert.match(own, /\bs2\b/)
      if (nd.tone === 'bad') assert.match(own, /\bs3\b/)
      if (nd.tone) assert.match(own, /pt-told/, `${W}px: «${nd.label}» is loaded`)
      else {
        assert.match(own, /\bs1\b/, `${W}px: «${nd.label}» is the faint sea, like every other branch`)
        assert.doesNotMatch(own, /pt-told/, `${W}px: «${nd.label}» is not loaded`)
      }
    })
  }
})

test('the root\'s title is in the light brush, a toned branch in its own wash: the two never look alike by position', async () => {
  const { TreePlot } = await load<{ TreePlot: (p: unknown) => unknown }>('src/chat/plot/Tree.tsx')
  const L = layoutTree(AREAS, 350)
  const svg = html(createElement(TreePlot as never, { L, label: 'x', seed: 2 }))
  // Branches without a tone: every one the same class of wash, whatever its place among its brothers.
  const untoned = L.nodes.filter((nd) => nd.kind === 'branch' && !nd.tone)
  assert.ok(untoned.length >= 3)
  const classes = new Set(tags(svg, 'pt-wash').filter((t) => !/pt-told/.test(t)).map((t) => /class="([^"]*)"/.exec(t)![1]))
  assert.equal(classes.size, 1, `${[...classes]}`)
})

test('the same hand draws the picture and its light: every thickened branch and outline is a line of the picture, a halo round a lit branch and a brush under a picked one', async () => {
  const { TreePlot, TreeLight } = await load<{ TreePlot: (p: unknown) => unknown; TreeLight: (p: unknown) => unknown }>('src/chat/plot/Tree.tsx')
  for (const [chart, W] of [[AREAS, 350], [DEEP, 320], [SMALL, 592]] as const) {
    const L = layoutTree(chart, W)
    const picture = html(createElement(TreePlot as never, { L, label: 'Un árbol', seed: 11 }))
    const drawn = new Set([...tags(picture, 'pt-edge'), ...tags(picture, 'pt-outline'), ...tags(picture, 'pt-rule')].map(dOf))
    for (const nd of L.nodes) {
      const light = html(createElement(TreeLight as never, { L, seen: { lit: { spot: { k: 'node', i: nd.i }, by: 'mouse' }, picked: [] }, seed: 11 }))
      const lit = [...tags(light, 'pt-edge-lit'), ...(nd.kind === 'root' ? [] : tags(light, 'pt-focus'))].map(dOf)
      assert.ok(lit.length >= 1, `${W}px: «${nd.label}» is lit`)
      for (const d of lit) assert.ok(drawn.has(d), `${W}px: what is lit on «${nd.label}» is not a line of the picture`)
      // The root has no outline: what is lit on it is a line on its title's brush.
      if (nd.kind === 'root') {
        const rule = tags(light, 'pt-focus').map(dOf)
        assert.equal(rule.length, 1)
        for (let i = 0, p = (rule[0]!.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number); i < p.length; i += 2) assert.ok(p[i]! >= nd.brush!.x - 1 && p[i]! <= nd.brush!.x + nd.brush!.w + 1 && Math.abs(p[i + 1]! - (nd.brush!.y + 4.2)) < 2, `${W}px: the lit line of the root is on its brush`)
      }
      // The light lies outside the outline of a branch, never over its words: its rings are paths with a hole where the branch is.
      assert.equal(count(light, 'pt-halo'), nd.kind === 'branch' ? 1 : 0, `${W}px: «${nd.label}»`)
      if (nd.kind === 'branch') assert.ok(/fill-rule="evenodd"/.test(light) && (light.match(/<path d="M[^"]*Z" fill-rule="evenodd"/g) ?? []).length === 3, 'three rings, each with the branch left clean')
      // The way home: a branch from the root down to the node (one for each level it is under), and the node's own.
      assert.ok(count(light, 'pt-edge-lit') >= nd.depth - 1, `${W}px: «${nd.label}»'s way from the root is lit`)
      // Picked: the brush of ink under the name of a branch, inside it (never on its outline); a leaf or the root has its line thickened instead.
      const picked = html(createElement(TreeLight as never, { L, seen: { picked: [{ k: 'node', i: nd.i }] }, seed: 11 }))
      assert.equal(count(picked, 'pt-pick'), nd.kind === 'branch' ? 1 : 0, `${W}px: «${nd.label}»`)
      if (nd.kind === 'branch') {
        const d = dOf(tags(picked, 'pt-pick')[0]!)
        const p = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
        const xs = p.filter((_, i) => i % 2 === 0)
        const ys = p.filter((_, i) => i % 2 === 1)
        assert.ok(Math.min(...xs) >= nd.x + 6 && Math.max(...xs) <= nd.x + nd.w - 6 && Math.min(...ys) > nd.base.at(-1)! && Math.max(...ys) < nd.y + nd.h - 1, `${W}px: the brush of «${nd.label}» is inside it, under its words`)
        assert.ok(Math.max(...xs) - Math.min(...xs) <= Math.max(...nd.lines.map((l) => textWidth(l, TREE.label * 1.04)), ...nd.subLines.map((l) => textWidth(l, TREE.sub))) + 2, `${W}px: and no wider than its words`)
      }
    }
  }
})

test('the drawing is the same for the same seed and different for another: a tree is painted by one hand', async () => {
  const { TreePlot } = await load<{ TreePlot: (p: unknown) => unknown }>('src/chat/plot/Tree.tsx')
  const L = layoutTree(AREAS, 350)
  const [a, b, c] = [3, 3, 4].map((seed) => html(createElement(TreePlot as never, { L, label: 'x', seed })))
  assert.equal(a, b)
  assert.notEqual(a, c)
  // And what has just arrived draws itself in once (styles/plot-paint.css), what was already there does not.
  const fresh = html(createElement(TreePlot as never, { L, label: 'x', seed: 3, fresh: true }))
  assert.match(fresh, /data-fresh/)
  assert.match(fresh, /pp-reveal/)
  assert.doesNotMatch(a, /data-fresh|pp-reveal/)
})
