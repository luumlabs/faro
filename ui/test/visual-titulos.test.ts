import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { installDom, settle } from './support/dom.ts'
import { load } from './support/render.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * A board shows the titles its agent wrote for each section as they are written (diseno-visuales.md §1: the page
 * never second-guesses the agent's words, nor hides them behind a list of phrases). Invented content only.
 */

const STANDS = {
  'api/store.ts': `
    const S = { asks: [], messages: {}, agents: [], conn: 'online', versions: {}, settings: {}, approvals: [], running: {}, taskProgress: {}, handoffs: [], control: {}, codes: {}, frames: {}, focus: {} }
    export const useStore = (pick) => (pick ? pick(S) : S)
    export const getState = () => S
    export const setState = () => {}
    export const api = () => ({ get: async () => null, post: async () => ({}), on: () => () => {} })
    export const sendMessage = async () => true
    export const bump = () => {}
    export const toast = () => {}
  `,
  'api/asks.ts': `
    export const answerAsk = async () => undefined
    export const pendingNow = () => false
    export const ask = async () => undefined
    export class LooksSecret extends Error {}
  `,
}

// api/platform.ts is also reached by relative paths the stand-ins do not catch: give the page a bare window first.
const g = globalThis as Record<string, unknown>
g.window ??= { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }
g.location ??= { search: '', hash: '', href: 'http://localhost/' }

const { Visual } = await load<{ Visual: (p: { visual: unknown }) => unknown }>('src/chat/Visual.tsx', STANDS)
const dom = installDom()
withWindowAsks(dom)
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const board = (title: string, boardTitle = 'Mi tablero') => ({
  v: 1,
  kind: 'board',
  title: boardTitle,
  locale: 'es',
  charts: [{ type: 'links', title, items: [{ url: 'https://blog.example/a', title: 'Un artículo', site: 'blog.example' }] }],
})

async function drawn(t: TestContext, visual: unknown) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Visual as never, { visual })))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host
}

test('a links section title the agent wrote is shown, whatever its first words are', async (t) => {
  const shown: Record<string, boolean> = {}
  for (const title of ['Lecturas para el fin de semana', 'Toca un artículo para leerlo', 'Pulsa en el que te guste', 'Tap on a story to read it', 'Click on one']) {
    shown[title] = ((await drawn(t, board(title))).textContent ?? '').includes(title)
  }
  assert.deepEqual(
    Object.entries(shown).filter(([, ok]) => !ok).map(([title]) => title),
    [],
    'every title is on the page',
  )
})

test('a piece\'s title is written as every piece\'s, under the board\'s own title or alone', async (t) => {
  const under = await drawn(t, board('Para leer', 'Lo de hoy'))
  assert.equal(under.querySelector('.vis-chart-title')?.textContent, 'Para leer')
  assert.equal(under.querySelector('.vis-board-title')?.textContent, 'Lo de hoy')
  const alone = await drawn(t, board('Para leer', ''))
  assert.equal(alone.querySelector('.vis-chart-title')?.textContent, 'Para leer')
  assert.equal(alone.querySelector('.vis-board-title'), null)
  // A chart, a calendar, a plan, a table and links beside them, as the server reads them: one lettering for all their
  // titles.
  const { readBoard } = await import('../../server/src/tools/visual-schema.ts')
  const mixed = await drawn(t, readBoard({
    title: 'Tu semana',
    locale: 'es',
    charts: [
      { type: 'bar', title: 'Gastos', labels: ['Lun', 'Mar'], series: [{ name: 'Euros', values: [12, 30] }] },
      { type: 'calendar', title: 'Citas', view: 'agenda', events: [{ date: '2026-11-24', time: '09:30', title: 'Dentista' }] },
      { type: 'steps', title: 'Lo que falta', style: 'checklist', items: [{ title: 'Pasaporte', status: 'done' }, { title: 'Maleta' }] },
      { type: 'table', title: 'Reservas', columns: ['Qué', 'Precio'], rows: [['Hotel', 96]] },
      { type: 'links', title: 'Para leer', items: [{ url: 'https://blog.example/a', title: 'Un artículo' }] },
    ],
  }, { resolve: (ref) => ref }).value)
  assert.deepEqual(
    mixed.querySelectorAll('.vis-chart-title').map((e: { textContent: string | null }) => e.textContent),
    ['Gastos', 'Citas', 'Lo que falta', 'Reservas', 'Para leer'],
  )
})
