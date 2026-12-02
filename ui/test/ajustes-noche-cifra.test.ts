// Three things she chose on 2 Dec 2026, after a walk through the demo: the drawings of Ajustes looked like generic line
// icons (a compass circle, a ruled box, a wash nearly gone, and none at all by night), so they are drawn by hand like
// the controls where she writes; by night the washes of Finanzas looked like grey stones and slabs, so a day with
// spending is a small light and each month a column of light; and a line of a single moment (the first day of a
// month) was a lonely dot on an empty grid, so it is said as its figure. Invented data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { asFigures } from '../src/components/chat/visual/plot.ts'
import type { Chart } from '../src/components/chat/visual/types.ts'
import { html, load } from './support/render.ts'

const g = globalThis as Record<string, unknown>
g.window ??= { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }
g.location ??= { search: '', hash: '', href: 'http://localhost/' }
// The stand-ins the visuals need (as in piezas-nuevas.test.ts): nothing is asked of the server.
const STORE = {
  'api/store.ts': `
    const S = { conn: 'online', connectionEpoch: 0, asks: [], messages: {}, agents: [], versions: {}, settings: {}, approvals: [], running: {}, taskProgress: {}, handoffs: [], control: {}, codes: {}, frames: {}, focus: {} }
    export const useStore = (pick) => (pick ? pick(S) : S)
    export const getState = () => S
    export const setState = () => {}
    export const api = () => ({ holdMedia: () => new Promise(() => {}), releaseMedia: () => {}, get: async () => null, post: async () => ({}), on: () => () => {} })
    export const store = { get: () => S, set: () => {}, subscribe: () => () => {} }
    export const sendMessage = async () => true
    export const bump = () => {}
    export const toast = () => {}
  `,
  'api/asks.ts': `
    export class LooksSecret extends Error {}
    export const answerAsk = async () => undefined
    export const pendingNow = () => false
    export const ask = async () => undefined
  `,
}
const { SettingArt } = await load<{ SettingArt: (p: unknown) => unknown }>('src/art/SettingArt.tsx', {})
const { Visual } = await load<{ Visual: (p: { visual: unknown }) => unknown }>('src/chat/Visual.tsx', STORE)

const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')
const sheet = (f: string) => read(f).replace(/\/\*[\s\S]*?\*\//g, '')
const block = (css: string, selector: string) => {
  const at = css.indexOf(`${selector} {`)
  assert.ok(at >= 0, selector)
  return css.slice(at, css.indexOf('}', at))
}

test('the drawings of Ajustes are drawn by hand: a wash under each, its ink with a tremor, no compass circle or ruled box', () => {
  for (const name of ['tu', 'reglas', 'modelo', 'conexiones', 'iphone', 'cofre', 'mac', 'datos']) {
    const svg = html(createElement(SettingArt as never, { name }))
    assert.match(svg, /<g class="setting-wash" filter="url\(#[^)]+w\)">.*<(path|ellipse|circle)/, `${name}: its wash`)
    assert.match(svg, /<g filter="url\(#[^)]+i\)" fill="none" stroke="var\(--ink\)"[^>]*>.*<path/, `${name}: its ink, through the hand`)
    assert.match(svg, /<feDisplacementMap in="SourceGraphic" in2="n" scale="3"/, `${name}: the ink's tremor`)
  }
  const ink = read('art/SettingArt.tsx').split('const INK')[1]!.split('export function')[0]!
  assert.doesNotMatch(ink, /<circle|<rect|<ellipse/, 'the ink is written in strokes, never a compass circle or a ruled box')
  // Its wash is no longer faded to almost nothing.
  assert.doesNotMatch(read('art/SettingArt.tsx'), /filter=\{`url\(#\$\{uid\}w\)`\} opacity=/)
})

test('by night the wash of each drawing of Ajustes takes the pigments that give light, adding light', () => {
  const css = sheet('styles/ajustes.css')
  for (const night of [block(css, ":root:not([data-theme='light']) .setting-wash"), block(css, ":root[data-theme='dark'] .setting-wash")]) {
    for (const tone of ['sea', 'light', 'sand', 'rose']) assert.match(night, new RegExp(`--wash-${tone}: var\\(--glow-${tone}\\);`), tone)
    assert.match(night, /mix-blend-mode: screen;/)
  }
})

test('Finanzas by day keeps its even washes; by night a day with spending is a small light and each month a column of light', () => {
  const css = sheet('styles/finanzas-meses.css')
  // By day, the stops of every light are alike: the same even wash as before.
  assert.match(block(css, '.fz-glow-core,\n.fz-glow-mid,\n.fz-glow-rim'), /stop-color: var\(--ink\);\s*stop-opacity: 0\.3;/)
  assert.match(block(css, '.fz-wash-top,\n.fz-wash-foot'), /stop-color: var\(--ink\);\s*stop-opacity: 0\.22;/)
  assert.match(block(css, '.fz-sea-top,\n.fz-sea-foot'), /stop-color: var\(--wash-sea\);\s*stop-opacity: 0\.55;/)
  assert.match(block(css, '.fz-months[data-focus] .fz-wash-top,\n.fz-months[data-focus] .fz-wash-foot'), /stop-color: var\(--wash-sand\);/)
  // No rule paints over the light with a flat fill.
  for (const body of ['.fz-blot-body', '.fz-mwash-body', '.fz-msea-body']) assert.doesNotMatch(block(css, body), /(^|\s)fill:/, body)
  const opacity = (b: string) => Number(/stop-opacity: ([\d.]+);/.exec(b)?.[1])
  for (const night of [":root:not([data-theme='light'])", ":root[data-theme='dark']"]) {
    const core = block(css, `${night} .fz-glow-core`)
    const mid = block(css, `${night} .fz-glow-mid`)
    const rim = block(css, `${night} .fz-glow-rim`)
    for (const b of [core, mid, rim]) assert.match(b, /stop-color: var\(--glow-light\);/)
    assert.ok(opacity(core) > opacity(mid) && opacity(mid) > opacity(rim) && opacity(rim) === 0, 'light that fades to nothing at its edge')
    assert.match(block(css, `${night} .fz-blot-pool`), /fill-opacity: 0;/)
    const top = block(css, `${night} .fz-months:not([data-focus]) .fz-wash-top`)
    const foot = block(css, `${night} .fz-months:not([data-focus]) .fz-wash-foot`)
    assert.match(top, /stop-color: var\(--glow-light\);/)
    assert.ok(opacity(top) > opacity(foot) * 5, 'light at the top of what went out, fading to the foot')
    assert.match(block(css, `${night} .fz-sea-top`), /stop-color: var\(--glow-sea\);/)
  }
})

const day: Chart = { type: 'line', title: 'Saldo de la cuenta', labels: ['1'], series: [{ name: 'Cuenta corriente', values: [2906.95] }], format: 'currency', currency: 'EUR' }

test('a line of a single moment is said as its figure, in its own format, its moment beside its name when it says something', () => {
  assert.deepEqual(asFigures(day, 'es'), { format: 'currency', currency: 'EUR', type: 'kpi', title: 'Saldo de la cuenta', items: [{ format: 'currency', currency: 'EUR', label: 'Cuenta corriente', value: 2906.95 }] })
  // A date says when; a bare number only with the axis's own word.
  assert.equal(asFigures({ type: 'area', labels: ['2026-12-01', '2026-12-02'], series: [{ name: 'Gasto', values: [12, null] }] }, 'es')?.items[0]?.note, '1 dic')
  assert.equal(asFigures({ ...day, xLabel: 'Día' } as Chart, 'es')?.items[0]?.note, 'Día 1')
  // Two moments are a line; a bar of one is a bar.
  assert.equal(asFigures({ ...day, labels: ['1', '2'], series: [{ name: 'a', values: [1, 2] }] } as Chart, 'es'), undefined)
  assert.equal(asFigures({ ...day, type: 'bar' } as Chart, 'es'), undefined)
  assert.equal(asFigures({ ...day, series: [{ name: 'a', values: [null] }] } as Chart, 'es'), undefined)
  // In the conversation: the figure under its title, never a lonely dot on an empty grid.
  const board = html(createElement(Visual as never, { visual: { v: 1, kind: 'board', title: 'Tu mes en cifras', locale: 'es', charts: [day] } }))
  assert.match(board, /<dl class="vis-metrics plot-kpis"><div><dd>2907\s€<\/dd><dt>Cuenta corriente<\/dt>/)
  assert.match(board, /<span class="vis-chart-title">Saldo de la cuenta<\/span>/)
  // A figure alone has the page to itself: larger than figures side by side.
  const alone = Number(/font-size: ([\d.]+)rem;/.exec(block(sheet('styles/plot.css'), '.plot-kpis > div:only-child dd'))?.[1])
  const beside = Number(/font-size: ([\d.]+)rem;/.exec(block(sheet('styles/chat.css'), '.vis-metrics dd'))?.[1])
  assert.ok(alone > beside, `${alone}rem alone, ${beside}rem beside others`)
})
