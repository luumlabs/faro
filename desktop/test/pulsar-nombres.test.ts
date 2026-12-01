import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { connectionProbe, pageLib, pageScript, pointProbe } from '../src/agent-page.ts'

/*
 * Every name a press can be read by goes with the control to the server (connectionControl: `names`, and `submitNames`
 * for the button Enter presses in a field's form), whatever presses it: a click by ref (describe), by a point
 * (pointProbe) or a key on the focused element (connectionProbe). The server's purchase check (server/src/agents/
 * step-guards.ts, H1) counts a press as buying when any of them reads as one, besides the label its path gives it.
 */

interface Fake {
  tagName: string
  attrs?: Record<string, string>
  innerText?: string
  textContent?: string
  value?: string
  type?: string
  imgs?: string[]
  svgTitles?: string[]
  byId?: Record<string, string>
  hers?: boolean
  form?: unknown
}

function node(o: Fake): any {
  const attrs = o.attrs ?? {}
  const imgs = (o.imgs ?? []).map((alt) => ({ alt, getAttribute: (n: string) => (n === 'alt' ? alt : null) }))
  const titles = (o.svgTitles ?? []).map((t) => ({ textContent: t }))
  const svg = titles.length ? { querySelector: (s: string) => (s === 'title' ? titles[0] : null), getAttribute: () => null } : null
  return {
    tagName: o.tagName,
    id: '',
    type: o.type ?? attrs.type ?? '',
    innerText: o.innerText ?? '',
    textContent: o.textContent ?? o.innerText ?? '',
    value: o.value ?? attrs.value ?? '',
    form: o.form ?? null,
    labels: [],
    isContentEditable: !!o.hers,
    shadowRoot: null,
    getAttribute: (n: string) => attrs[n] ?? null,
    hasAttribute: (n: string) => n in attrs,
    matches: () => true,
    closest: (s: string) => (s === 'form' ? (o.form ?? null) : o.hers && s.includes('data-faro-person') ? {} : null),
    querySelector: (s: string) => (s === 'img' ? (imgs[0] ?? null) : s === 'svg' ? svg : null),
    querySelectorAll: (s: string) => (s === 'img' ? imgs : s === 'svg title' ? titles : []),
    getRootNode: () => ({ getElementById: (id: string) => (o.byId?.[id] !== undefined ? { innerText: o.byId[id], textContent: o.byId[id] } : null) }),
  }
}

/** A form with these submit buttons and a field in it. */
function field(attrs: Record<string, string>, value: string, ...buttons: any[]) {
  const f: any = { querySelectorAll: () => buttons, querySelector: () => null }
  for (const b of buttons) b.form = f
  return node({ tagName: 'INPUT', attrs: { type: 'text', ...attrs }, value, form: f })
}

const BUTTONS: [string, any, string][] = [
  ['an image with its alt', node({ tagName: 'BUTTON', imgs: ['Comprar ya'] }), 'Comprar ya'],
  ['an SVG with its title', node({ tagName: 'BUTTON', svgTitles: ['Comprar ya'] }), 'Comprar ya'],
  ['its title, with an arrow drawn', node({ tagName: 'BUTTON', attrs: { title: 'Realizar pedido' }, innerText: '→' }), 'Realizar pedido'],
  ['aria-labelledby', node({ tagName: 'INPUT', attrs: { type: 'submit', name: 'placeYourOrder1', 'aria-labelledby': 'announce' }, byId: { announce: 'Realizar pedido' } }), 'Realizar pedido'],
  ['an input button by its value', node({ tagName: 'INPUT', attrs: { type: 'submit', value: 'Realizar pedido' } }), 'Realizar pedido'],
  ['the text it shows, with a hidden spinner', node({ tagName: 'BUTTON', innerText: 'Realizar pedido', textContent: 'ProcesandoRealizar pedido' }), 'Realizar pedido'],
  ['the text it holds, though it shows none', node({ tagName: 'BUTTON', innerText: '', textContent: 'Pagar ahora' }), 'Pagar ahora'],
  ['its aria-label over what it shows', node({ tagName: 'BUTTON', attrs: { 'aria-label': 'Pagar ahora' }, innerText: '→' }), 'Pagar ahora'],
]

test('a button carries every name it can be read by: its text and what it holds, aria-label, aria-labelledby, title, value, an image’s alt, an SVG’s title', () => {
  const L = pageLib() as any
  for (const [what, el, name] of BUTTONS) {
    assert.ok(L.connectionControl(el).names.includes(name), what)
    // The button Enter presses in a field of its form, too.
    assert.ok(L.connectionControl(field({ placeholder: 'Nota' }, '', el)).submitNames.includes(name), `${what} (submit)`)
  }
  // The label each way of pressing gave it stays as it was.
  assert.equal(L.connectionControl(BUTTONS[2]![1]).label, 'Realizar pedido')
  assert.equal(L.connectionControl(BUTTONS[5]![1]).label, 'ProcesandoRealizar pedido')
})

test('a field is named by its labels, placeholder and name, never by what is written in it; a rich text field of hers never by her words', () => {
  const L = pageLib() as any
  const q = field({ placeholder: 'Buscar productos', name: 'q', title: 'Buscar' }, 'esterilla de yoga')
  const names: string[] = L.connectionControl(q).names
  for (const n of ['Buscar productos', 'q', 'Buscar']) assert.ok(names.includes(n), n)
  assert.ok(!names.some((n) => n.includes('esterilla')))
  const mine = node({ tagName: 'DIV', attrs: { 'aria-label': 'Mensaje', contenteditable: 'true' }, innerText: 'mi dirección es calle Mayor 1', hers: true })
  assert.deepEqual(L.connectionControl(mine).names, ['Mensaje'])
})

test('a click by a point and a key on the focused element carry the same names as a click by ref', () => {
  const el = BUTTONS[0]![1]
  const L = { ...(pageLib() as any), deepHit: () => el, isSecret: () => false, describeShort: () => '', scrolledSince: () => false }
  const g = globalThis as any
  const was = g.location
  g.location = { href: 'https://www.tienda.es/checkout' }
  try {
    assert.ok(pointProbe(L, { x: 1, y: 1 })!.names.includes('Comprar ya'))
  } finally {
    g.location = was
  }
  const focused = runInNewContext(pageScript(connectionProbe, {}), { document: { activeElement: el }, CSS: { escape: (s: string) => s } })
  assert.ok(focused.names.includes('Comprar ya'))
})

test('a page that breaks the reading of the other names never stops the press: its label is read as before', () => {
  const L = pageLib() as any
  const el = { ...node({ tagName: 'BUTTON', attrs: { 'aria-label': 'Comprar ya' } }), querySelectorAll: () => { throw new Error('roto') } }
  const control = L.connectionControl(el)
  assert.equal(control.label, 'Comprar ya')
  assert.deepEqual(control.names, [])
})
