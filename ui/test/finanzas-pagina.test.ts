import { after, mock, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, useState, type ReactNode } from 'react'
import type { BankCategory, BankTransaction } from '../../shared/banking.ts'
import { transactionDay } from '../../shared/finance-sums.ts'
import { rowsInCurrency, spendLines } from '../src/finanzas/model.ts'
import { dateKey } from '../src/views/finance-data.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { inventedBank } from './support/finanzas-datos.ts'
import { createRequire } from 'node:module'

/*
 * Finanzas with its lens, running in a page (react-dom's client over the test document; diseno-finanzas.md §2.5,
 * §2.7, §2.8; critica.md §11.3 F1): touching a line of «En qué se fue» filters Movements to exactly the movements that
 * make its figure, and the list adds up to that very figure; each drawn cross takes away only its facet; a currency is
 * a button that moves the whole page to it; the live region says each change of the lens; and the movement she has
 * open stays in her hands after she changes its category, even when it no longer fits the lens. Invented data only.
 */

type Comp = (p: Record<string, unknown>) => ReactNode
// The category and scroll scenarios need several days in the selected month.
// Only freeze the calendar. React and the DOM keep their real scheduling timers.
const sampleDate = new Date(2026, 10, 30, 12)
mock.timers.enable({ apis: ['Date'], now: sampleDate.valueOf() })
after(() => mock.timers.reset())
const today = dateKey(sampleDate)
// The page first, while node has no page (its language stays Spanish); then the page, then react-dom.
const STANDS: Record<string, string> = {
  platform: `
    export const platform = 'web'
    export const mobileLayout = true
    export const haptic = async () => {}
    export const openExternal = async () => {}
    export const copyText = async () => true
    export const FaroSecure = {}
    export const biometricError = (e) => e
    export const autonomySigningMessage = () => ''
    export const ruleDeleteSigningMessage = () => ''
    export const approvalSigningMessage = () => ''
  `,
  store: `
    const state = { versions: {}, asks: [], conn: 'online' }
    export const useStore = (pick) => (pick ? pick(state) : state)
    export const getState = () => state
    export const setState = () => {}
    export const toast = () => {}
    export const store = { get: () => state, set: () => {}, subscribe: () => () => {} }
    export const api = () => ({ get: async () => ({}), put: async () => ({}), post: async () => ({}) })
  `,
  asks: `
    export const ask = async () => undefined
    export const readAsk = () => undefined
    export const answerAsk = async () => {}
    export const openCreatedAgent = () => {}
    export class LooksSecret extends Error {}
  `,
  approvals: `
    export const MODAL_SELECTOR = '[data-modal]'
  `,
}
/**
 * The whole page bundled with the device and the server stood in (support/render.ts does the same for one
 * component; the page also reaches them from inside api/, by './platform.ts', which that one does not cover).
 */
async function loadPage<T>(file: string): Promise<T> {
  const { build } = await import('esbuild')
  const out = await build({
    entryPoints: [new URL(`../${file}`, import.meta.url).pathname],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    logLevel: 'silent',
    external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/server'],
    define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{"DEV":false,"PROD":true}' },
    plugins: [
      {
        name: 'stand-ins',
        setup(b) {
          b.onResolve({ filter: /(^|\/)(platform|store|asks|approvals)(\.ts)?$/ }, (args) => {
            const name = /(platform|store|asks|approvals)(\.ts)?$/.exec(args.path)![1]!
            return /\/api$/.test(args.resolveDir) || args.path.includes('/api/') ? { path: name, namespace: 'stand-in' } : undefined
          })
          b.onLoad({ filter: /.*/, namespace: 'stand-in' }, (args) => ({ contents: STANDS[args.path]!, loader: 'js' }))
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }))
        },
      },
    ],
  })
  const module = { exports: {} as T }
  new Function('require', 'module', 'exports', out.outputFiles[0]!.text)(createRequire(new URL('../package.json', import.meta.url)), module, module.exports)
  return module.exports
}
const { Page } = await loadPage<{ Page: Comp }>('src/views/Finanzas.tsx')
const dom = installDom()
// What the watercolour behind the figures asks of a page: nothing is painted in node.
const g = globalThis as Record<string, unknown>
g.getComputedStyle = () => ({ getPropertyValue: () => '' })
g.MutationObserver = class {
  observe() {}
  disconnect() {}
}
g.Image = class {}
;(dom.window as unknown as Record<string, unknown>).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
// The months and the days draw to the width of their box (useWidth): here, a column of 592, as on the Mac.
const measured = FakeElement.prototype.getBoundingClientRect
FakeElement.prototype.getBoundingClientRect = function (this: FakeElement) {
  const r = measured.call(this)
  return r.width ? r : { ...r, width: 592, right: r.left + 592 }
}
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const bank = inventedBank(7, today, 120, 4)
const view = (rows: BankTransaction[]) => ({ accounts: bank.accounts, transactions: rows, history: [], connections: [], syncHours: 12, syncing: false, grants: {}, agentId: null })

/** The page with its own data, as Finanzas holds them: a category she picks is saved at once. */
function Host({ rows }: { rows: BankTransaction[] }) {
  const [data, setData] = useState(() => view(rows))
  const onCategory = async (row: BankTransaction, category: BankCategory) => setData((d) => ({ ...d, transactions: d.transactions.map((r) => (r.id === row.id ? { ...r, category, categorySource: 'user' as const } : r)) }))
  return createElement(Page as never, { data, apply: () => {}, reload: () => {}, onCategory })
}

async function mount(t: TestContext, node: ReactNode) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(node))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host
}

const click = async (el: FakeElement) => {
  el.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  await settle()
}
const all = (host: FakeElement, selector: string) => host.querySelectorAll(selector)
const one = (host: FakeElement, selector: string) => {
  const el = host.querySelectorAll(selector)[0]
  assert.ok(el, `${selector} is on the page`)
  return el
}
/** A figure as the page writes it (es-ES: «1.234,56 €»), back to a number. */
const amount = (text: string) => {
  const raw = text.replace(/[^\d,.-]/g, '')
  const decimal = raw.lastIndexOf(',') > raw.lastIndexOf('.') ? ',' : '.'
  return Number(raw.replace(decimal === ',' ? /\./g : /,/g, '').replace(',', '.'))
}
/** Every movement in the list, «Ver más» pressed until there is no more. */
async function everyMovement(host: FakeElement) {
  for (let i = 0; i < 200; i++) {
    const more = all(host, 'button.fz-more')[0]
    if (!more) break
    await click(more)
  }
  return all(host, 'li.fz-mov')
}
const live = (host: FakeElement) => all(host, 'p[aria-live]').at(-1)?.textContent ?? ''

test('touching a line filters Movements to exactly what makes its figure, and the list adds up to it', async (t) => {
  const host = await mount(t, createElement(Host, { rows: bank.rows }))
  const first = all(host, 'button.fz-line')
  assert.ok(first.length >= 3, 'the lines of this month are buttons')
  assert.ok(first.every((b) => b.getAttribute('aria-pressed') === 'false'), 'nothing is chosen at first')
  assert.equal(all(host, '.fz-lens').length, 0, 'and Movements is the list of always')
  // A named category (not «Otros», not «Sin ordenar»).
  const line = first.find((b) => !(b.parentNode as FakeElement).className.includes('loose') && (b.textContent ?? '').length > 0)!
  const figure = amount(one(line, '.fz-num').textContent!)
  await click(line)
  assert.equal(line.getAttribute('aria-pressed'), 'true')
  assert.ok(one(host, '.fz-lines').hasAttribute('data-focus'), 'the others step back')
  const lens = one(host, '.fz-lens')
  const rows = await everyMovement(host)
  assert.ok(rows.length > 0)
  // Every movement listed went out (none in, none pending), and together they are the line's figure to the cent.
  let sum = 0
  for (const row of rows) {
    const num = one(row, '.fz-num')
    assert.ok(!num.className.includes(' in'), 'only what went out')
    assert.ok(!row.className.includes('pending'), 'never what is pending')
    sum += amount(num.textContent!)
  }
  assert.equal(Math.round(sum * 100), Math.round(figure * 100), `the list adds up to ${figure}`)
  // The lens line says how many and how much: the same figure.
  assert.match(lens.textContent!, new RegExp(`${rows.length} movimientos?`))
  assert.ok(lens.textContent!.includes(one(line, '.fz-num').textContent!), `«${lens.textContent}» carries the line's figure`)
  assert.match(live(host), /^Ahora miras .+ en .+: \d+ movimientos? · .+\.$/)
})

test('each drawn cross takes away only its facet, and the live region says so', async (t) => {
  const host = await mount(t, createElement(Host, { rows: bank.rows }))
  // Last month (a button under its column) and a category shown in both months: two facets, two crosses.
  const thisMonth = new Set(all(host, 'button.fz-line .fz-line-name').map((n) => n.textContent))
  const months = all(host, 'button.fz-mon')
  assert.ok(months.length >= 4, 'a column for each month kept')
  const previous = months.at(-2)!
  await click(previous)
  assert.equal(previous.getAttribute('aria-pressed'), 'true')
  const shared =
    all(host, 'button.fz-line').find((b) => {
      const name = one(b, '.fz-line-name').textContent
      return name !== 'Otros' && name !== 'Sin ordenar' && thisMonth.has(name)
    }) ?? all(host, 'button.fz-line').find((b) => thisMonth.has(one(b, '.fz-line-name').textContent))
  await click(shared ?? all(host, 'button.fz-line')[0]!)
  const crosses = all(host, 'button.fz-lens-x')
  assert.equal(crosses.length, 2, 'the category and the time')
  assert.ok(crosses.every((x) => /^Dejar de mirar .+/.test(x.getAttribute('aria-label') ?? '')), 'each says what it lets go of')
  assert.ok(crosses.every((x) => x.querySelectorAll('svg path').length > 0 && x.querySelectorAll('svg path').every((p) => !p.hasAttribute('filter'))), 'drawn by hand, without a filter')
  // The time goes; the category stays (now this month, said without a cross).
  await click(crosses[1]!)
  assert.equal(all(host, 'button.fz-lens-x').length, 1)
  assert.ok(all(host, 'button.fz-mon').every((b) => b.getAttribute('aria-pressed') === 'false'), 'no month chosen')
  assert.ok(all(host, 'button.fz-mon').at(-1)!.hasAttribute('data-now'), 'back to this month, said in ink')
  assert.ok(all(host, 'button.fz-line').some((b) => b.getAttribute('aria-pressed') === 'true'), 'the category is still chosen')
  await click(all(host, 'button.fz-lens-x')[0]!)
  assert.equal(all(host, '.fz-lens').length, 0, 'nothing chosen: the list of always')
  assert.equal(live(host), 'Todo de nuevo.')
})

test('a currency is a button: the page moves to it, and the one that was first steps down to its place', async (t) => {
  const host = await mount(t, createElement(Host, { rows: bank.rows }))
  const before = one(host, '.fz-figure-num').textContent!
  assert.match(before, /€/)
  const dollars = one(host, 'button.fz-also-btn')
  assert.match(dollars.textContent!, /\$/)
  assert.match(dollars.getAttribute('title')!, /^Ver en USD$/)
  await click(dollars)
  assert.match(one(host, '.fz-figure-num').textContent!, /\$/, 'the big figure is in dollars')
  assert.match(one(host, 'button.fz-also-btn').textContent!, /€/, 'and the euros are the button now')
  // The lines of the lens currency come first, and a line chosen there filters in dollars.
  const line = all(host, 'button.fz-line')[0]!
  assert.match(one(line, '.fz-num').textContent!, /\$/)
  await click(line)
  const rows = await everyMovement(host)
  assert.ok(rows.length > 0 && rows.every((r) => /\$/.test(one(r, '.fz-num').textContent!)), 'only dollars are listed')
})

test('the movement she has open stays after she changes its category, even out of the lens, until she closes it', async (t) => {
  const host = await mount(t, createElement(Host, { rows: bank.rows }))
  const line = all(host, 'button.fz-line').find((b) => !(b.parentNode as FakeElement).className.includes('loose'))!
  await click(line)
  const counted = () => Number(/(\d+) movimientos?/.exec(one(host, '.fz-lens').textContent!)![1])
  const n = counted()
  assert.equal((await everyMovement(host)).length, n)
  const open = all(host, 'button.fz-mov-line')[0]!
  const what = one(open, '.fz-mov-what').textContent
  await click(open)
  assert.equal(open.getAttribute('aria-expanded'), 'true')
  // Another category than the one she is looking at.
  const chosen = line.textContent!
  const other = all(host, 'button.fz-cat').find((b) => !chosen.includes(b.textContent!) && b.textContent !== 'Ninguna' && b.textContent !== 'Entre mis cuentas')!
  await click(other)
  assert.equal(other.getAttribute('aria-pressed'), 'true', 'saved')
  assert.equal(counted(), n - 1, 'the lens no longer counts it')
  assert.equal(all(host, 'li.fz-mov.open').length, 1, 'but it is still open in her hands')
  assert.equal(one(one(host, 'li.fz-mov.open'), '.fz-mov-what').textContent, what)
  assert.equal((await everyMovement(host)).length, n, 'listed with the lens\'s own')
  // Closed, it goes: it is not one of the lens's any more.
  await click(one(host, 'li.fz-mov.open button.fz-mov-line'))
  assert.equal((await everyMovement(host)).length, n - 1)
})

/** An invented bank whose «Otros» this month holds several categories, on today's date (the page runs on today). */
function bankWithOthers(): BankTransaction[] {
  for (let seed = 7; seed < 40; seed++) {
    const { rows } = inventedBank(seed, today, 120, 4)
    const month = rowsInCurrency(rows, bank.accounts, 'EUR').filter((r) => { const d = transactionDay(r.date); return d !== null && d.slice(0, 7) === today.slice(0, 7) && d <= today })
    if ((spendLines(month).lines.find((l) => l.id === 'other')?.folded?.length ?? 0) > 1) return rows
  }
  throw new Error('no invented bank folds this month into «Otros»')
}
const said = (label: string | null) => /: ([\d.,]+\s€)/.exec(label ?? '')?.[1]

test('on the first day of a month the calendar lists only the current day’s movements', async (t) => {
  const first = new Date(2026, 11, 1, 12)
  mock.timers.setTime(first.valueOf())
  t.after(() => mock.timers.setTime(sampleDate.valueOf()))
  const rows = inventedBank(7, dateKey(first), 120, 4).rows
  const host = await mount(t, createElement(Host, { rows }))
  const days = all(host, 'button.fz-day').filter(b => /movimiento/.test(b.getAttribute('aria-label') ?? ''))
  assert.equal(days.length, 1)
  await click(days[0]!)
  assert.ok((await everyMovement(host)).length > 0)
})

test('with «Otros» chosen, a day and a month read what tapping them lists, and «Otros» stays chosen with what it held', async (t) => {
  const host = await mount(t, createElement(Host, { rows: bankWithOthers() }))
  const otros = () => all(host, 'button.fz-line').find((b) => one(b, '.fz-line-name').textContent === 'Otros')
  await click(otros()!)
  assert.equal(otros()!.getAttribute('aria-pressed'), 'true')
  assert.match(one(host, '.fz-lens').textContent!, /^Otros/)
  // A day of the calendar that reads some of «Otros»: tapped, the lens lists that very figure.
  const day = all(host, 'button.fz-day').filter((b) => /movimiento/.test(b.getAttribute('aria-label') ?? '')).at(-1)
  assert.ok(day, 'some day of this month has «Otros»')
  const figure = said(day.getAttribute('aria-label'))!
  await click(day)
  assert.equal(day.getAttribute('aria-pressed'), 'true')
  const lens = one(host, '.fz-lens').textContent!
  assert.match(lens, /^Otros/, `«${lens}»: «Otros» is still what it looks at`)
  assert.ok(lens.includes(figure), `«${lens}» lists the ${figure} the day read`)
  assert.equal(otros()?.getAttribute('aria-pressed'), 'true', 'and its line is still chosen, with that figure')
  assert.equal(one(otros()!, '.fz-num').textContent, figure)
  assert.ok(all(host, '.fz-blot-body').length > 0, 'the calendar keeps its blots')
  // Every month column reads, with «Otros», what tapping it lists.
  for (const month of all(host, 'button.fz-mon').slice(1, -1)) {
    const reads = said(month.getAttribute('aria-label'))!
    await click(month)
    assert.equal(month.getAttribute('aria-pressed'), 'true')
    assert.ok(one(host, '.fz-lens').textContent!.includes(reads), `${month.getAttribute('aria-label')} · lens «${one(host, '.fz-lens').textContent}»`)
    if (reads !== '0,00 €') assert.equal(one(otros()!, '.fz-num').textContent, reads)
  }
})

test('tapping a day keeps the calendar under the finger, though the lines above it change', async (t) => {
  // A page that scrolls in its own box, as the app's view does; the calendar sits under «En qué se fue», whose lines
  // follow the lens's time: here each line is 40 px of the page above the calendar.
  const scroller = dom.document.body.appendChild(dom.document.createElement('div'))
  Object.assign(scroller, { scrollHeight: 6000, clientHeight: 800, scrollTop: 900 })
  const style = g.getComputedStyle
  g.getComputedStyle = (el: unknown) => ({ getPropertyValue: () => '', overflowY: el === scroller ? 'auto' : 'visible' })
  const laid = FakeElement.prototype.getBoundingClientRect
  let host: FakeElement | null = null
  FakeElement.prototype.getBoundingClientRect = function (this: FakeElement) {
    const r = laid.call(this)
    if (!host || !/\bfz-days(-wrap)?\b/.test(this.className)) return r
    const top = 1200 + 40 * host.querySelectorAll('button.fz-line').length - scroller.scrollTop
    return { ...r, top, y: top, bottom: top + r.height }
  }
  t.after(() => {
    FakeElement.prototype.getBoundingClientRect = laid
    g.getComputedStyle = style
    scroller.parentNode?.removeChild(scroller)
  })
  host = scroller.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Host, { rows: bank.rows })))
  await settle()
  t.after(() => root.unmount())
  const top = () => one(host!, '.fz-days').getBoundingClientRect().top
  const lines = all(host, 'button.fz-line').length
  const before = top()
  // A screen reader's own press, and a click of the mouse on the calendar itself.
  const days = all(host, 'button.fz-day').filter((b) => /movimiento/.test(b.getAttribute('aria-label') ?? ''))
  await click(days.at(-1)!)
  assert.ok(all(host, 'button.fz-line').length < lines, 'a day has fewer lines than the month: what is above shrank')
  assert.equal(top(), before, 'the calendar stays where it was')
  assert.notEqual(scroller.scrollTop, 900, 'the page moved under it instead')
  assert.ok(days.length > 1)
  const weeks = host.querySelectorAll('.fz-cal tbody tr').length
  const surface = one(host, '.fz-days .ex-surface')
  surface.box = { left: 0, top: top(), width: 592, height: 24 + 56 * weeks + 2 }
  const cell = days[0]!.parentNode as FakeElement
  const row = (cell.parentNode as FakeElement)
  const c = (row.childNodes as FakeElement[]).indexOf(cell)
  const r = ((row.parentNode as FakeElement).childNodes as FakeElement[]).indexOf(row)
  const x = (592 / 7) * (c + 0.5)
  const y = top() + 24 + 56 * r + 28
  const pointer = (type: string, buttons: number) => surface.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y, buttons, button: 0 }))
  const was = top()
  pointer('pointerdown', 1)
  await settle()
  pointer('pointerup', 0)
  await settle(60)
  assert.equal(days[0]!.getAttribute('aria-pressed'), 'true', 'the mouse chose that day')
  assert.equal(top(), was, 'and the calendar stayed under it')
  // Something chosen elsewhere moves nothing.
  const still = scroller.scrollTop
  await click(all(host, 'button.fz-mon').at(-2)!)
  assert.equal(scroller.scrollTop, still)
})
