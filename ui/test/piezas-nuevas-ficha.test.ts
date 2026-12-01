import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import type { FactsChart } from '../src/components/chat/visual/types.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { load } from './support/render.ts'

/*
 * A ficha's picture in a page with react-dom's client (chat/Facts.tsx), for what only happens once the picture has
 * loaded: a thing on a white background (a product's photo) is printed whole on the print's paper, the same paper the
 * articles' cards use (by night a warm parchment, never the photo's cold white); a square or a portrait goes beside
 * the name, and only a landscape stays as wide as the page; and a ficha drawn again has both from the start, so
 * nothing jumps. Invented pictures: what the page reads of them is said here.
 */

// The conversation's pictures arrive at once, by their id.
const STANDS = {
  'api/store.ts': `
    const S = { conn: 'online', connectionEpoch: 0, messages: {}, settings: {} }
    export const useStore = (pick) => (pick ? pick(S) : S)
    export const getState = () => S
    export const setState = () => {}
    export const api = () => ({ holdMedia: async (id) => 'blob:' + id, releaseMedia: () => {}, get: async () => null, post: async () => ({}), on: () => () => {} })
    export const store = { get: () => S, set: () => {}, subscribe: () => () => {} }
  `,
  'api/asks.ts': `
    export class LooksSecret extends Error {}
    export const ask = async () => undefined
  `,
}

type Comp = (p: { chart: FactsChart }) => unknown
// The component first, while node has no page (the language stays Spanish); then the page, then react-dom. What it
// reaches of the device (api/platform.ts, by paths the stand-ins do not catch) finds a bare window meanwhile.
const g = globalThis as Record<string, unknown>
g.window ??= { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }
g.location ??= { search: '', hash: '', href: 'http://localhost/' }
const { Facts } = await load<{ Facts: Comp }>('src/chat/Facts.tsx', STANDS)
const dom = installDom()
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

/*
 * The one thing the page reads of a picture: the colour of its edge, from a copy twelve pixels across (Links.tsx
 * hasWhiteGround). Here every pixel of the copy is `ground`.
 */
let ground = [255, 255, 255, 255]
const make = dom.document.createElement.bind(dom.document)
Object.assign(dom.document, {
  createElement(name: string) {
    if (name !== 'canvas') return make(name)
    return { width: 0, height: 0, getContext: () => ({ drawImage() {}, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => ground[i % 4]!) }) }) }
  },
})

const ficha = (image: string): FactsChart => ({ type: 'facts', title: 'Maleta de cabina Leo 55', image, facts: [{ label: 'Peso', value: '2,4 kg' }] })

async function mount(t: TestContext, chart: FactsChart) {
  const host = dom.document.body.appendChild(dom.document.createElement('div')) as FakeElement
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Facts as never, { chart })))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return {
    figure: () => host.querySelector('figure')!,
    print: () => host.querySelector('.pn-print')!,
    /** The picture arrives: its size, and the event a browser sends when it has it. */
    async loaded(width: number, height: number) {
      const img = host.querySelector('img')
      assert.ok(img, 'the picture is in its print')
      Object.assign(img, { naturalWidth: width, naturalHeight: height })
      img.dispatchEvent(new FakeEvent('load', { bubbles: false, cancelable: false }))
      await settle()
    },
  }
}

test('a product on a white ground is printed whole on the print\'s paper, and a square one goes beside its name', async (t) => {
  ground = [253, 253, 252, 255]
  const f = await mount(t, ficha('img_maleta1'))
  // Before it loads, nothing is guessed: no shape and no paper of its own.
  assert.equal(f.figure().getAttribute('data-shape'), null)
  assert.equal(f.print().hasAttribute('data-cut'), false)
  await f.loaded(800, 800)
  assert.ok(f.print().hasAttribute('data-cut'), 'printed on the paper, whole')
  assert.equal(f.figure().getAttribute('data-shape'), 'tall', 'a square goes beside the name on the phone')
  assert.equal(f.print().style.getPropertyValue('--pn-ratio'), '1.000')
})

test('a photo is a print laid on the page: its own colours, and a landscape as wide as the page', async (t) => {
  ground = [62, 88, 104, 255]
  const f = await mount(t, ficha('img_faro1'))
  await f.loaded(1600, 900)
  assert.equal(f.print().hasAttribute('data-cut'), false)
  assert.equal(f.figure().getAttribute('data-shape'), 'wide')
  // A portrait (a book's cover) goes beside the name too.
  const book = await mount(t, ficha('img_libro1'))
  await book.loaded(600, 900)
  assert.equal(book.figure().getAttribute('data-shape'), 'tall')
})

test('a ficha drawn again has its print\'s shape and paper from the start: nothing jumps when it comes back', async (t) => {
  ground = [255, 255, 255, 255]
  const first = await mount(t, ficha('img_maleta2'))
  await first.loaded(700, 840)
  // Seen again (the conversation opened later, or scrolled back to): before its picture has loaded a second time.
  ground = [0, 0, 0, 255]
  const again = await mount(t, ficha('img_maleta2'))
  assert.equal(again.figure().getAttribute('data-shape'), 'tall')
  assert.ok(again.print().hasAttribute('data-cut'), 'its ground is read once, not again')
})
