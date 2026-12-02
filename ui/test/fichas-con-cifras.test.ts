// What she asked for on 1 Dec 2026, looking at a board of fichas full of figures (a report of how two projects were
// doing): it looked strange, each ficha a narrow column of broken lines beside another. A ficha that says more than a
// few words a fact now goes down the page fact by fact and takes the board's whole width, its label a rubric in the
// light's ink; the figure that opens a value is in Faro's letter, larger in a report; and by night its wash is a small
// light, no longer a brown stone beside its name (chat/Facts.tsx, styles/piezas-nuevas.css). Invented data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { createElement } from 'react'
import * as facts from '../src/components/chat/visual/facts.ts'
import type { Chart, FactsChart } from '../src/components/chat/visual/types.ts'
import { html, load } from './support/render.ts'

const { fichaOf, saysMore, valueParts } = facts

const g = globalThis as Record<string, unknown>
g.window ??= { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }
g.location ??= { search: '', hash: '', href: 'http://localhost/' }
const { Facts } = await load<{ Facts: (p: unknown) => unknown }>('src/chat/Facts.tsx', {
  'api/store.ts': `
    const S = { messages: {}, settings: {}, approvals: [], control: {}, focus: {} }
    export const useStore = (pick) => (pick ? pick(S) : S)
    export const getState = () => S
    export const api = () => ({ holdMedia: () => new Promise(() => {}), releaseMedia: () => {}, get: async () => null, on: () => () => {} })
    export const store = { get: () => S, set: () => {}, subscribe: () => () => {} }
  `,
})

/** A report: how a channel did this month, its figures with their notes. */
const REPORT: FactsChart = {
  type: 'facts',
  title: 'Cuaderno de Faros · alcance',
  facts: [
    { label: 'Canal · 1–28 nov.', value: '≈8.400 vistas · 62,5 horas · +44 suscriptores', detail: '318 suscriptores en total. Studio estimó 1.120 vistas en las últimas 48 horas.' },
    { label: 'Shorts · 1–28 nov.', value: '91 % de las vistas llegó del feed · 58,3 % se quedó a mirar' },
    { label: 'Versiones', value: '1.4.0: 210 → 236 · 1.4.1: 88 → 131' },
  ],
  note: 'Las horas de Analytics no son las horas válidas para el programa.',
}

/** A notebook page: a lighthouse in a few words a fact. */
const LIGHTHOUSE: FactsChart = {
  type: 'facts',
  title: 'Faro de Punta Cumplida',
  facts: [
    { label: 'Encendido', value: '1867' },
    { label: 'Altura de la luz', value: '63 m', detail: 'sobre el nivel del mar' },
    { label: 'Alcance', value: '24 millas' },
  ],
}

const shown = (v: string) => valueParts(v).map((p) => (typeof p === 'string' ? p : `[${p.figure}${p.unit ? `|${p.unit}` : ''}]`)).join('')

test('the figure that opens a value or one of its parts is apart, its % or currency after it; the rest is the same text', () => {
  assert.equal(shown('≈8.400 vistas · 62,5 horas · +44 suscriptores'), '[≈8.400] vistas · [62,5] horas · [+44] suscriptores')
  assert.equal(shown('91 % de las vistas llegó del feed · 58,3 % se quedó a mirar'), '[91| %] de las vistas llegó del feed · [58,3| %] se quedó a mirar')
  assert.equal(shown('9 Shorts públicos; 1 vídeo largo'), '[9] Shorts públicos; [1] vídeo largo')
  assert.equal(shown('1 870 impresiones'), '[1 870] impresiones', 'thousands apart by a space are one figure')
  assert.equal(shown('12,50 € con desayuno'), '[12,50| €] con desayuno')
  assert.equal(shown('1867'), '[1867]')
  assert.equal(shown('2,1 % de CTR sobre 1.870 impresiones'), '[2,1| %] de CTR sobre 1.870 impresiones', 'a number inside a sentence stays in it')
  // Never the inside of a version, an hour, a duration or a range, nor a value that opens with words.
  for (const v of ['1.4.0: 210 → 236 · 1.4.1: 88 → 131', '12:30', '3:05 de media', '1–28 nov.', 'Google: 58 visitas · reddit.com: 22', '3M de vistas', 'Lunes a viernes; 9:00 a 14:00']) assert.equal(shown(v), v, v)
  // Copied or read aloud, a value is exactly what was written.
  for (const f of REPORT.facts) assert.equal(valueParts(f.value).map((p) => (typeof p === 'string' ? p : p.figure + (p.unit ?? ''))).join(''), f.value)
})

test('a ficha that says more than a few words a fact takes the board\'s whole width, whatever was asked; a few words stay side by side', () => {
  assert.equal(saysMore(fichaOf(REPORT)), true)
  assert.equal(saysMore(fichaOf(LIGHTHOUSE)), false)
  assert.equal(saysMore(fichaOf({ ...LIGHTHOUSE, facts: [{ label: 'Visitas', value: '312 personas', detail: 'Ventana previa: 2.050 y 571. Son clones del código, no instalaciones.' }] })), true, 'a long note says more too')
  // Visual.tsx with its imports left out but the ficha's reading (as in pintura-del-chat.test.ts): spanOf is pure.
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL('../src/chat/Visual.tsx', import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => (name === 'react' ? { memo: (f: unknown) => f } : name === '../components/chat/visual/facts.ts' ? facts : {}) })
  const spanOf = module.exports.spanOf as (c: Chart, n: number) => string
  const spansOf = (c: Chart[]) => [...(module.exports.spansOf as (c: Chart[]) => string[])(c)]
  assert.equal(spanOf({ ...REPORT, span: 'half' }, 4), 'full')
  assert.deepEqual(spansOf([{ ...REPORT, span: 'half' }, { ...REPORT, title: 'Marea', span: 'half' }]), ['full', 'full'], 'two reports, one under the other')
  assert.deepEqual(spansOf([{ ...LIGHTHOUSE, span: 'half' }, { ...LIGHTHOUSE, title: 'Faro de Maspalomas', span: 'half' }]), ['half', 'half'], 'two lighthouses side by side')
})

test('a report goes down the page: its rubric, its figures apart and its note, and every word of it a text node', () => {
  const page = html(createElement(Facts as never, { chart: REPORT }))
  assert.match(page, /<figure class="vis-chart pn-facts" data-more="">/)
  assert.match(page, /<dt>Canal · 1–28 nov\.<\/dt><dd><span class="pn-fig">≈8\.400<\/span> vistas · <span class="pn-fig">62,5<\/span> horas · <span class="pn-fig">\+44<\/span> suscriptores<small>318 suscriptores/)
  assert.match(page, /<span class="pn-fig">91<span class="pn-fig-u"> %<\/span><\/span> de las vistas/)
  assert.match(page, /<dd>1\.4\.0: 210 → 236 · 1\.4\.1: 88 → 131<\/dd>/, 'a version is not a figure')
  // A notebook page is no report.
  assert.doesNotMatch(html(createElement(Facts as never, { chart: LIGHTHOUSE })), /data-more/)
})

test('how it looks: a report in one column, its rubric in the light\'s ink and its figures larger; by night the wash is a small light', () => {
  const css = readFileSync(new URL('../src/styles/piezas-nuevas.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const block = (selector: string, from = 0) => {
    const at = css.indexOf(`${selector} {`, from)
    assert.ok(at >= 0, selector)
    return css.slice(at, css.indexOf('}', at))
  }
  assert.match(block(".pn-facts[data-more] .pn-fact"), /grid-template-columns: minmax\(0, 1fr\);/)
  const rubric = block(".pn-facts[data-more] .pn-fact dt")
  assert.match(rubric, /font: var\(--t-label\);/)
  assert.match(rubric, /text-transform: uppercase;/)
  assert.match(rubric, /color: var\(--beam-ink\);/)
  const size = (b: string) => Number(/font(?:-size)?: (?:400 )?([\d.]+)em/.exec(b)?.[1])
  const page = size(block('.pn-fig'))
  const report = size(block(".pn-facts[data-more] .pn-fig"))
  assert.ok(page > 1 && report > page, `${page}em on a page, ${report}em in a report`)
  assert.match(block('.pn-fig'), /var\(--serif\)/)
  assert.ok(size(block('.pn-fig-u')) < 1, 'its % smaller than the figure')
  // By night, in both ways of saying it is night: the light's pigment only, adding light, its edge lost in the dark.
  const nights = [block(":root:not([data-theme='light']) .pn-blot"), block(":root[data-theme='dark'] .pn-blot")]
  for (const night of nights) {
    for (const tone of ['sea', 'light', 'sand', 'rose']) assert.match(night, new RegExp(`--wash-${tone}: var\\(--glow-light\\);`), tone)
    assert.match(night, /mix-blend-mode: screen;/)
    assert.match(night, /(?:^|\s)mask: radial-gradient\(/)
  }
})
