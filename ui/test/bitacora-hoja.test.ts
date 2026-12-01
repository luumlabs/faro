import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as rules from '../src/api/notices/rules.ts'
import { onItsBar, readNotice, TOLD_COLLAPSE, TOLD_WHOLE, toldLine, toldOrder, toldShown } from '../src/api/notices/rules.ts'

/*
 * The Bitácora as the day's page (views/Bitacora.tsx, ui/Notices.tsx, styles/bitacora.css):
 *   - it reads in the order she needs it: what waits for her answer, her day, then what Faro told her and did. In a
 *     wide window the day sits in the margin, beside the rest; in a narrow one it comes right after what needs her
 *     (it used to be the last thing, below every notice);
 *   - many notices do not bury the page: the first few show, the urgent ones always, the rest behind «Ver todo», and
 *     one touch («Todo visto») says she has seen them all, as one call to the Mac;
 *   - an answer that waited in a chat reads as what Faro answered and where, not as «Faro terminó» again and again
 *     (the Mac keeps one per chat: server/test/aviso-al-terminar.test.ts), and what asks for her attention goes first;
 *   - each thing at its hour: the next one of her day is said in the header, and from the evening tomorrow is on the
 *     page without a tap.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

function load(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as any }
  const code = transformSync(read(file), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  runInNewContext(code, {
    module,
    exports: module.exports,
    Date,
    Set,
    Map,
    JSON,
    setTimeout,
    clearTimeout,
    Promise,
    require: (name: string) => (name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : (dependencies[name] ?? {})),
    ...globals,
  })
  return module.exports
}

function all(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const c of node) all(c, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const c of [node.props?.children].flat(Infinity)) all(c, pred, out)
  return out
}
const classes = (n: any): string[] => (typeof n?.props?.className === 'string' ? n.props.className.split(/\s+/) : [])
const byClass = (tree: any, cls: string) => all(tree, (n) => classes(n).includes(cls))
/** What the page under test built lives in another realm (node:vm): compared here as plain data. */
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v))
const textOf = (node: any): string =>
  node == null || typeof node === 'boolean'
    ? ''
    : typeof node === 'string' || typeof node === 'number'
      ? String(node)
      : Array.isArray(node)
        ? node.map(textOf).join('')
        : textOf(node.props?.children)

function bitacora(today: unknown, store: Record<string, unknown>, nowMs = Date.parse('2026-11-23T12:00:00.000Z'), o: { coming?: unknown; failing?: unknown[]; online?: boolean; readAt?: number } = {}) {
  const stub = (name: string) => (p: any) => ({ type: name, props: p })
  const told = stub('Told')
  const trouble = stub('Trouble')
  const lighthouse = stub('Lighthouse')
  const standing = () => null
  const mod = load('views/Bitacora.tsx', {
    react: { useState: (init: unknown) => [init, () => {}] },
    '../chat/hooks.ts': { useNow: () => nowMs },
    '../chat/Handoff.tsx': { HeldControlBar: stub('HeldControlBar') },
    '../api/asks.ts': { pendingNow: () => true },
    '../api/notifications.ts': { openTarget: () => {}, useTold: () => [{ id: 'ntf_1', at: '', title: 'x' }] },
    '../api/store.ts': { useStore: (f: any) => f(store) },
    '../api/today.ts': { ...load('api/today.ts', {}),
      useComing: (open: boolean) => ({ coming: open ? (o.coming ?? null) : null, failed: false }),
      useToday: () => ({ today, failing: o.failing ?? [], failed: false, online: o.online ?? true, retry: () => {}, putAside: () => {}, readAt: o.readAt ?? 0 }),
    },
    '../components/coming.ts': {
      dayDate: (s: string) => new Date(s),
      dayLines: (items: unknown[]) => ({ shown: items.slice(0, 4), more: Math.max(0, items.length - 4) }),
      isTomorrow: (date: string, now: Date) => new Date(`${date}T12:00:00`).toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toDateString(),
    },
    '../art/ControlArt.tsx': { ControlArt: stub('ControlArt') },
    '../art/Lighthouse.tsx': { Lighthouse: lighthouse },
    '../art/Wash.tsx': { Wash: stub('Wash') },
    '../components/approval-model.ts': { keyedApproval: () => null },
    '../fmt.ts': { clock: () => '12:00', dayMonth: () => '23 nov', weekday: () => 'lunes' },
    '../i18n/index.ts': { t: (k: string, v?: Record<string, unknown>) => (v ? `${k}(${Object.values(v).join('|')})` : k) },
    '../ui/Icon.tsx': { Icon: stub('Icon') },
    '../ui/Learned.tsx': { Learned: stub('Learned') },
    '../ui/AskCard.tsx': { AskCard: stub('AskCard') },
    '../ui/Notices.tsx': { Standing: standing, Told: told },
    '../ui/SafePermission.tsx': { SafePermission: stub('SafePermission') },
    '../ui/Trouble.tsx': { Trouble: trouble },
    '../words.ts': { greeting: () => 'Buenos días', hora: () => 'dia' },
  })
  return { tree: mod.Bitacora({ onTalk: () => {} }), told, standing, trouble, lighthouse, mod }
}

/** The page with the lines of «Te aviso» chosen (the harness above always has one). */
function bitacoraWith(today: unknown, lines: unknown[], nowMs = Date.parse('2026-11-23T12:00:00.000Z')) {
  const stub = (name: string) => (p: any) => ({ type: name, props: p })
  const mod = load('views/Bitacora.tsx', {
    react: { useState: (init: unknown) => [init, () => {}] },
    '../chat/hooks.ts': { useNow: () => nowMs },
    '../chat/Handoff.tsx': { HeldControlBar: stub('HeldControlBar') },
    '../api/asks.ts': { pendingNow: () => true },
    '../api/notifications.ts': { openTarget: () => {}, useTold: () => lines },
    '../api/store.ts': { useStore: (f: any) => f(store()) },
    '../api/today.ts': { ...load('api/today.ts', {}), useComing: () => ({ coming: null, failed: false }), useToday: () => ({ today, failing: [], failed: false, online: true, retry: () => {}, putAside: () => {}, readAt: 0 }) },
    '../components/coming.ts': { dayDate: (s: string) => new Date(s), dayLines: (items: unknown[]) => ({ shown: items, more: 0 }), isTomorrow: () => false },
    '../art/ControlArt.tsx': { ControlArt: stub('ControlArt') },
    '../art/Lighthouse.tsx': { Lighthouse: stub('Lighthouse') },
    '../art/Wash.tsx': { Wash: stub('Wash') },
    '../components/approval-model.ts': { keyedApproval: () => null },
    '../fmt.ts': { clock: () => '12:00', dayMonth: () => '23 nov', weekday: () => 'lunes' },
    '../i18n/index.ts': { t: (k: string) => k },
    '../ui/Icon.tsx': { Icon: stub('Icon') },
    '../ui/Learned.tsx': { Learned: stub('Learned') },
    '../ui/AskCard.tsx': { AskCard: stub('AskCard') },
    '../ui/Notices.tsx': { Standing: () => null, Told: stub('Told') },
    '../ui/SafePermission.tsx': { SafePermission: stub('SafePermission') },
    '../ui/Trouble.tsx': { Trouble: stub('Trouble') },
    '../words.ts': { greeting: () => 'Buenos días', hora: () => 'dia' },
  })
  // The page's own «Lo que viene» drawn too, so its text can be read.
  const tree = mod.Bitacora({ onTalk: () => {} })
  return tree
}

/** A component of the page itself (not a stub), drawn: its tree. */
const drawn = (tree: any, name: string) => all(tree, (n) => typeof n.type === 'function' && n.type.name === name).map((n) => n.type(n.props))

const store = (patch: Record<string, unknown> = {}) => ({ settings: { userName: 'Marta' }, approvals: [], asks: [], running: {}, ready: true, taskProgress: {}, handoffs: [], agents: [], ...patch })
const aDay = {
  agenda: [{ kind: 'event', title: 'Comida con Lucía', where: 'La Lonja', at: '2026-11-23T14:00:00.000Z' }],
  done: [{ id: 'd1', at: '2026-11-23T09:00:00Z', kind: 'action', text: 'Revisó el correo' }],
  running: [],
}

test('the page reads in the order she needs it: what waits for her, her day, then what Faro told her and did', () => {
  const broken = { id: 'model', state: 'error', label: 'Modelo', detail: 'sin saldo', fix: 'Abrir Ajustes' }
  const { tree, told, standing, trouble } = bitacora(aDay, store({ asks: [{ id: 'ask_1' }] }), undefined, { failing: [broken] })
  const body = byClass(tree, 'bt-body')[0]
  const parts = [body.props.children].flat(Infinity).filter((c: any) => c && typeof c === 'object')
  assert.deepEqual(
    parts.map((c: any) => classes(c).find((k) => k === 'bt-top' || k === 'bt-side' || k === 'bt-rest')),
    ['bt-top', 'bt-side', 'bt-rest'],
  )
  const [top, side, rest] = parts
  assert.equal(byClass(top, 'bt-priority').length, 1, 'what asks for her hand comes first')
  // What is broken has its button and goes with what needs her hand: the header already announces it.
  assert.equal(all(top, (n) => n.type === trouble).length, 1)
  assert.equal(all(rest, (n) => n.type === trouble).length, 0)
  assert.equal(all(top, (n) => n.type === 'aside').length, 0)
  // That Faro is paused is said on top; the offer to notify her waits at the foot, never above a question.
  assert.deepEqual(all(top, (n) => n.type === standing).map((n) => n.props.part), ['pause'])
  assert.deepEqual(all(rest, (n) => n.type === standing).map((n) => n.props.part), ['offer'])
  // Her day is an aside (the margin of the page) and keeps the id the words of the header jump to.
  assert.equal(side.type, 'aside')
  assert.equal(side.props.id, 'bt-day-sec')
  assert.equal(side.props.tabIndex, -1, 'a jump from the header can give it the focus')
  const [day] = drawn(side, 'DayLine')
  assert.match(textOf(byClass(day, 'day')[0]), /Comida con Lucía/)
  // Where it is goes under what it is, as its own small line: no « · » glued to the title.
  assert.equal(textOf(byClass(day, 'day-what')[0].props.children[1]), 'La Lonja')
  assert.equal(all(rest, (n) => n.type === told).length, 1, 'what Faro told her comes after her day')
  assert.equal(byClass(rest, 'bt-timeline').length, 1)
  assert.equal(drawn(rest, 'DayLine').length, 0)
})

test('the header says the next thing of her day instead of how many there are', () => {
  const noon = new Date('2026-11-23T12:00:00.000Z')
  const at = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 23, h, m)).toISOString()
  const { mod } = bitacora(aDay, store())
  const agenda = [
    { kind: 'reminder', title: 'Enviar el contrato', at: null, overdue: true },
    { kind: 'event', title: 'Cumpleaños de Leo', at: at(0), allDay: true },
    { kind: 'event', title: 'Café', at: at(9) },
    { kind: 'task', title: 'Resumen de la semana', at: at(12, 10) },
    { kind: 'event', title: 'Comida con Lucía', at: at(12, 34) },
    { kind: 'event', title: 'Clase de cerámica', at: at(18, 30) },
  ]
  // What is near says how long is left; what is later, its hour. What passed, has no hour or is late is not «next»,
  // and neither is what Faro set itself to do (it is not her appointment).
  assert.equal(mod.nextUp(agenda, noon), 'ui.siguienteCerca(Comida con Lucía|ui.enMin(34))')
  assert.equal(mod.nextUp([...agenda.slice(0, 4), agenda[5]], noon), 'ui.siguienteHora(12:00|Clase de cerámica)')
  assert.equal(mod.nextUp(agenda.slice(0, 4), noon), undefined)
  // When today holds no more and it is the evening, tomorrow's first.
  const tomorrow = [{ kind: 'task', title: 'Resumen de la mañana', at: at(31) }, { kind: 'event', title: 'Vuelo a Tenerife', at: at(33, 40) }]
  assert.equal(mod.nextUp(agenda.slice(0, 4), noon, tomorrow), 'ui.siguienteManana(12:00|Vuelo a Tenerife)')
  assert.equal(mod.nextUp(agenda, noon, tomorrow), 'ui.siguienteCerca(Comida con Lucía|ui.enMin(34))', 'today comes first while it holds something')
  const glance = (next?: string) => plain(mod.quickGlance({ handoffs: 0, waiting: 0, told: 0, running: 0, agenda: 3 }, next))
  assert.deepEqual(glance('Comida con Lucía, en 34 min'), [{ id: 'day', target: 'bt-day-sec', label: 'Comida con Lucía, en 34 min', tone: 'ink' }])
  assert.equal(glance()[0].label, 'ui.resumenHoy(3)')
})

test('what has no hour leaves the hour column empty and says so under its name; what Faro does itself says it', () => {
  const now = new Date(2026, 10, 23, 12, 0, 0)
  const today = {
    agenda: [
      { kind: 'reminder', title: 'Enviar el contrato', at: null, overdue: true },
      { kind: 'event', title: 'Cumpleaños de Leo', at: new Date(2026, 10, 23, 0, 0).toISOString(), allDay: true },
      { kind: 'task', title: 'Resumen de la semana', at: new Date(2026, 10, 23, 16, 0).toISOString() },
    ],
    done: [],
    running: [],
  }
  const { tree } = bitacora(today, store(), now.getTime())
  const [day] = drawn(byClass(tree, 'bt-side')[0], 'DayLine')
  const rows = all(day, (n) => n.type === 'li')
  const cell = (row: any, type: string) => all(row, (n) => n.type === type).map(textOf)
  // «Atrasado» and «todo el día» are wider than an hour: they go under the name, and only what is late carries the light.
  assert.deepEqual(cell(rows[0], 'time'), [''])
  assert.deepEqual(cell(rows[0], 'em'), ['ui.atrasado'])
  assert.equal(all(rows[0], (n) => n.type === 'em')[0].props.className, undefined)
  assert.deepEqual(cell(rows[1], 'time'), [''])
  assert.deepEqual(cell(rows[1], 'em'), ['ui.todoElDia'])
  assert.equal(all(rows[1], (n) => n.type === 'em')[0].props.className, 'day-quiet')
  assert.deepEqual(cell(rows[2], 'time'), ['12:00'])
  assert.match(textOf(rows[2]), /ui\.loHaceFaro/)
})

test('from the evening the page shows tomorrow without a tap: the complete read when it has arrived, what it already knew meanwhile', () => {
  const day = (hour: number, coming?: unknown) => {
    const now = new Date(2026, 10, 23, hour, 0, 0)
    const today = { agenda: [{ kind: 'event', title: 'Clase de cerámica', at: new Date(2026, 10, 23, 18, 30).toISOString() }, { kind: 'event', title: 'Vuelo a Tenerife', where: 'Barajas T4', at: new Date(2026, 10, 24, 9, 40).toISOString() }], done: [], running: [] }
    const { tree } = bitacora(today, store(), now.getTime(), { coming })
    const node = all(tree, (n) => typeof n.type === 'function' && n.type.name === 'ComingDays')[0]
    return { node, drawn: node.type(node.props) }
  }
  // At noon tomorrow stays behind «Lo que viene», and nothing is read for it.
  const noon = day(12)
  assert.equal(noon.node.props.early, false)
  assert.equal(byClass(noon.drawn, 'bt-morrow').length, 0)
  // At eight in the evening it is on the page at once, from what /api/today already knew.
  const evening = day(20)
  assert.equal(evening.node.props.early, true)
  const [morrow] = byClass(evening.drawn, 'bt-morrow')
  assert.equal(textOf(all(morrow, (n) => n.type === 'h3')[0]), 'ui.manana')
  const lineOf = (section: any) => textOf(drawn(section, 'DayLine')[0])
  assert.match(lineOf(morrow), /Vuelo a Tenerife/)
  assert.match(lineOf(morrow), /Barajas T4/)
  assert.doesNotMatch(lineOf(morrow), /Clase de cerámica/)
  // When the days ahead arrive, tomorrow is theirs: her Reminders are there too, and it is not listed twice.
  const full = { pending: false, days: [{ date: '2026-11-24', items: [{ kind: 'reminder', title: 'Llevar el pasaporte', at: new Date(2026, 10, 24, 7, 0).toISOString() }, { kind: 'event', title: 'Vuelo a Tenerife', at: new Date(2026, 10, 24, 9, 40).toISOString() }] }, { date: '2026-11-26', items: [{ kind: 'event', title: 'Dentista', at: new Date(2026, 10, 26, 16, 30).toISOString() }] }] }
  const read = day(20, full)
  assert.match(lineOf(byClass(read.drawn, 'bt-morrow')[0]), /Llevar el pasaporte.*Vuelo a Tenerife/)
  // A tomorrow that the full read finds empty is not on the page (what was known before is not kept beside it).
  const empty = day(20, { pending: false, days: [full.days[1]] })
  assert.equal(byClass(empty.drawn, 'bt-morrow').length, 0)
})

test('the morning brief is the morning’s: by the evening its headline and its weather leave the header', () => {
  const today = { ...aDay, brief: { id: 'b', headline: 'Hoy comes con Lucía', weather: '18° y despejado', needsYou: [] } }
  const header = (hour: number) => textOf(byClass(bitacora(today, store(), new Date(2026, 10, 23, hour).getTime()).tree, 'bt-head-in')[0])
  assert.match(header(10), /Hoy comes con Lucía/)
  assert.match(header(10), /18° y despejado/)
  assert.doesNotMatch(header(20), /Hoy comes con Lucía|18° y despejado/)
})

test('a calm day stays calm whatever Faro did, and never calls an unread calendar «free»', () => {
  const quiet = { agenda: [], done: [{ id: 'd1', at: '2026-11-23T09:00:00Z', kind: 'memory', text: 'Aprendí 2 cosas sobre ti', parts: ['m1'] }], running: [], agendaPending: false }
  const calm = bitacora(quiet, store(), undefined)
  // useTold is stubbed with one line in this harness: a truly quiet page has none.
  void calm
  const page = (today: unknown) => {
    const stubbed = bitacoraWith(today, [])
    return { tree: stubbed, sum: textOf(byClass(stubbed, 'bt-sum')[0]) }
  }
  const free = page(quiet)
  assert.equal(free.sum, 'ui.diaEnCalma')
  assert.equal(byClass(free.tree, 'bt-side').length, 0, 'no «Hoy» block on a free day')
  assert.equal(byClass(free.tree, 'bt-timeline').length, 1, 'what Faro did today is still told')
  assert.equal(byClass(free.tree, 'bt-ahead').length, 1)
  // Without her yes to read the calendar the page does not say «día libre».
  assert.equal(page({ ...quiet, calendarPermission: 'off' }).sum, 'ui.nadaQuePreguntar')
  // Nothing done and nothing running: no «He hecho» block, and no sentence saying that nothing was done.
  const bare = page({ agenda: [], done: [], running: [] })
  assert.equal(byClass(bare.tree, 'bt-timeline').length, 0)
  assert.doesNotMatch(textOf(bare.tree), /nadaHecho/)
})

test('before the day is read the header claims nothing: no «Todo en calma», only what is known to wait for her', () => {
  // Nothing read yet and nothing waiting: the greeting stands alone (the page says «Miro tu día…» below).
  assert.equal(byClass(bitacoraWith(null, []), 'bt-sum').length, 0)
  // A question waits (the store knows it live): that is said even before the day arrives.
  const waiting = bitacora(null, store({ asks: [{ id: 'ask_1' }] })).tree
  assert.equal(textOf(byClass(waiting, 'bt-sum')[0]), 'ui.unaCosaEspera')
})

test('a day with appointments but an unread calendar says so instead of «Tu día está libre»', () => {
  const told: unknown[] = [{ id: 'ntf_1', at: '', title: 'x' }]
  const side = (today: unknown) => textOf(byClass(bitacoraWith(today, told), 'bt-side')[0])
  assert.match(side({ agenda: [], done: [], running: [] }), /ui\.diaLibre/)
  assert.match(side({ agenda: [], done: [], running: [], calendarPermission: 'off' }), /ui\.sinCalendario/)
  assert.match(side({ agenda: [], done: [], running: [], agendaPending: true }), /ui\.mirandoDia/)
})

test('without a connection the page says what it shows is from when it was read', () => {
  const readAt = new Date(2026, 10, 23, 10, 41).getTime()
  const date = (o: { online: boolean; readAt: number }) => textOf(byClass(bitacora(aDay, store(), undefined, o).tree, 'bt-date')[0])
  assert.match(date({ online: false, readAt }), /ui\.sinConexionDesde\(12:00\)/)
  assert.doesNotMatch(date({ online: true, readAt }), /sinConexionDesde/)
})

test('the light shines softly while online or working, and dims when offline and idle', () => {
  const light = (s: Record<string, unknown>, o?: { online: boolean; readAt: number }) => {
    const page = bitacora(aDay, s, undefined, o)
    return all(page.tree, (n) => n.type === page.lighthouse)[0].props.lit
  }
  assert.equal(light(store(), { online: false, readAt: Date.now() }), false)
  assert.equal(light(store(), { online: true, readAt: Date.now() }), true)
  assert.equal(light(store({ running: { cnv_1: 'agt_1' } }), { online: false, readAt: Date.now() }), true)
})

test('with nothing waiting for her the first part is empty, and the page hides it instead of leaving a gap', () => {
  const { tree, standing } = bitacora(aDay, store())
  const top = byClass(tree, 'bt-top')[0]
  // All it holds is what stands whatever the day (that Faro is paused), which draws nothing when there is nothing
  // to say: the element is then empty.
  const inside = [top.props.children].flat(Infinity).filter((c: any) => c !== null && c !== undefined && c !== false)
  assert.equal(inside.length, 1)
  assert.equal(inside[0].type, standing)
  assert.equal(standing(), null)
  const css = read('styles/bitacora.css')
  assert.match(css, /\.bt-top:empty \{\n  display: none;\n\}/)
})

test('in a wide window her day goes to the margin and stays beside the whole page; narrower, it is one column', () => {
  const css = read('styles/bitacora.css')
  const wide = css.slice(css.indexOf('@media (min-width: 1100px) {'))
  const block = wide.slice(0, wide.indexOf('\n}\n') + 3)
  assert.match(block, /\.bt-body \{\n\s+grid-template-columns: minmax\(0, 1fr\) var\(--bt-side\);/)
  // A day longer than the page never opens a gap between what she is asked and the rest: the spare room goes below.
  assert.match(block, /grid-template-rows: auto 1fr;/)
  assert.match(block, /\.bt-top,\n\s+\.bt-rest \{\n\s+grid-column: 1;/)
  assert.match(block, /\.bt-side \{\n\s+grid-column: 2;\n\s+grid-row: 1 \/ span 2;\n\s+position: sticky;/)
  // Outside that query nothing places the three parts: they follow the order of the page.
  const narrow = css.slice(0, css.indexOf('@media (min-width: 1100px) {'))
  assert.doesNotMatch(narrow, /\.bt-side \{/)
})

function notices() {
  const dismissed: string[] = []
  const sweeps: string[][] = []
  let open = false
  const tick = (p: any) => ({ type: 'ControlArt', props: p })
  const mod = load('ui/Notices.tsx', {
    react: { useEffect: () => {}, useState: (v: unknown) => [v, () => {}] },
    '../ajustes/acts.ts': { setPaused: async () => {}, useAct: () => ({ run: async () => {} }) },
    '../api/notifications.ts': { openTap: () => {} },
    '../api/notices/rules.ts': rules,
    '../api/store.ts': { holdToasts: () => {}, useStore: () => false },
    '../art/ControlArt.tsx': { ControlArt: tick },
    '../fmt.ts': { clock: () => '10:00', dayShort: () => '22 nov' },
    '../i18n/index.ts': { t: (k: string, v?: Record<string, unknown>) => (v ? `${k}:${JSON.stringify(v)}` : k) },
    './Icon.tsx': { Icon: (p: any) => ({ type: 'Icon', props: p }) },
    './Learned.tsx': { Learned: () => null },
  })
  const line = (i: number, urgent = false) => ({ id: `ntf_${i}`, at: '', title: `Aviso ${i}`, body: '', urgent, tap: {} })
  // The page holds whether the list is unfolded (only what is drawn counts as seen): here, this variable.
  const draw = (lines: unknown[]) => mod.Told({ lines, all: open, onAll: (next: boolean) => void (open = next), onDismiss: (id: string) => dismissed.push(id), onDismissAll: (ids: string[]) => sweeps.push(ids) })
  return { mod, line, draw, dismissed, sweeps, tick }
}

test('many notices fold after the first few; the urgent ones never fold away', () => {
  const { line } = notices()
  assert.equal(TOLD_COLLAPSE, 4)
  assert.equal(TOLD_WHOLE, 6)
  // Hiding one or two lines behind a tap saves nothing: up to six are simply shown.
  const few = [line(1), line(2), line(3), line(4), line(5), line(6)]
  assert.deepEqual(toldShown(few, false), few)
  const many = [line(1), line(2), line(3), line(4), line(5), line(6, true), line(7)]
  assert.deepEqual(toldShown(many, false).map((l) => l.id), ['ntf_1', 'ntf_2', 'ntf_3', 'ntf_4', 'ntf_6'])
  assert.equal(toldShown(many, true).length, 7)
})

test('«Ver todo» opens the rest and says how many there are; «Todo visto» clears them in one go', () => {
  const { line, draw, dismissed, sweeps } = notices()
  const many = Array.from({ length: 9 }, (_, i) => line(i + 1))
  let tree = draw(many)
  assert.equal(byClass(tree, 'told-line').length, 4)
  const more = byClass(tree, 'bt-more')[0]
  assert.equal(textOf(more), 'ui.verTodo:{"n":9}')
  assert.equal(more.props['aria-expanded'], false)
  more.props.onClick()
  tree = draw(many)
  assert.equal(byClass(tree, 'told-line').length, 9)
  assert.equal(textOf(byClass(tree, 'bt-more')[0]), 'ui.mostrarMenos')

  byClass(tree, 'told-all')[0].props.onClick()
  assert.deepEqual(plain(sweeps), [many.map((l) => l.id)])
  assert.deepEqual(dismissed, [], 'one sweep, not nine separate dismissals')
})

test('one or two notices need neither: no «Ver todo» and no «Todo visto»', () => {
  const { line, draw } = notices()
  const tree = draw([line(1), line(2)])
  assert.equal(byClass(tree, 'told-line').length, 2)
  assert.equal(byClass(tree, 'bt-more').length, 0)
  assert.equal(byClass(tree, 'told-all').length, 0)
  assert.equal(draw([]), null)
  // Six: all on the page, with «Todo visto» and nothing to unfold.
  const six = draw(Array.from({ length: 6 }, (_, i) => line(i + 1)))
  assert.equal(byClass(six, 'told-line').length, 6)
  assert.equal(byClass(six, 'bt-more').length, 0)
  assert.equal(byClass(six, 'told-all').length, 1)
})

test('a line of «Te aviso»: the chat under an answer, how many stand behind it, and what a digest bundled', () => {
  const { draw, tick } = notices()
  const answer = { id: 'ntf_a', at: '', title: 'Ya hice el check-in.', body: '', where: 'Viaje a Tenerife', answers: 3, urgent: false, tap: {} }
  const digest = { id: 'ntf_d', at: '', title: 'Mientras dormías', body: '', items: ['El abono caduca el viernes', 'Mañana llueve en Tenerife'], still: true, urgent: false, tap: {} }
  const tree = draw([answer, digest])
  const [first, second] = byClass(tree, 'told-line')
  assert.equal(textOf(byClass(first, 'told-where')[0]), 'Viaje a Tenerife · avisos.nRespuestas:{"n":3}')
  assert.equal(first.type, 'button', 'a line that leads to its chat is touched whole')
  // The digest is read right here: its items are on the page, and the line is words, not a button to nowhere.
  assert.equal(second.type, 'div')
  assert.deepEqual(byClass(second, 'told-items')[0].props.children.map(textOf), ['El abono caduca el viernes', 'Mañana llueve en Tenerife'])
  // Each line keeps its own small «visto»: a drawn tick with its words for a screen reader.
  const ticks = byClass(tree, 'told-dismiss')
  assert.equal(ticks.length, 2)
  assert.equal(ticks[0].props['aria-label'], 'avisos.descartarAviso: Ya hice el check-in.')
  assert.equal(all(ticks[0], (n) => n.type === tick)[0].props.name, 'picked')
})

/** `api/notifications.ts` with its world stubbed: what `/api/today` answered, what the store holds, what the Mac was told. */
function notifications(o: { handoffs?: { conversationId: string }[] } = {}) {
  const posts: { path: string; body: any }[] = []
  const bumps: string[] = []
  const effects: (() => void)[] = []
  const state = { asks: [], handoffs: o.handoffs ?? [], agents: [] }
  const mod = load('api/notifications.ts', {
    // The page is in front (the store of «is it facing her» answers with its own snapshot).
    react: { useEffect: (f: () => void) => void effects.push(f), useSyncExternalStore: (_sub: unknown, get: () => unknown) => get() },
    '../i18n/index.ts': { t: (k: string) => k },
    '../words.ts': { MAC_PROOF: '' },
    './asks.ts': { readDigest: (raw: any) => raw?.digest ?? null },
    './notices/iphone.ts': { handled: () => {} },
    './notices/rules.ts': rules,
    './platform.ts': { platform: 'desktop' },
    './store.ts': {
      api: () => ({ post: async (path: string, body: unknown) => void posts.push({ path, body }) }),
      bump: (what: string) => void bumps.push(what),
      getState: () => state,
      hasClient: () => true,
      useStore: (f: any) => f(state),
    },
  }, { document: { hasFocus: () => true, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} }, window: { addEventListener: () => {}, removeEventListener: () => {} }, localStorage: { getItem: () => null, setItem: () => {} } })
  /** The lines the page gets, and which notices that drawing marked as seen. */
  const told = (today: unknown, all = false) => {
    effects.length = 0
    posts.length = 0
    const lines = mod.useTold(today, all)
    for (const run of effects) run()
    return { lines, seen: posts.filter((x) => x.path === '/api/notifications/seen' && !x.body.read).flatMap((x) => plain(x.body.ids)) as string[] }
  }
  return { mod, posts, bumps, told }
}

test('seeing several notices at once is one call to the Mac and one repaint', () => {
  const { mod, posts, bumps } = notifications()
  mod.dismissNotices(['ntf_a', '', 'ntf_b', 'ntf_c'])
  assert.deepEqual(plain(posts), [{ path: '/api/notifications/seen', body: { ids: ['ntf_a', 'ntf_b', 'ntf_c'], read: true } }])
  assert.deepEqual(bumps, ['notifications'])
  // One alone goes the same way, and nothing at all asks nothing.
  mod.dismissNotice('ntf_d')
  mod.dismissNotices([])
  assert.equal(posts.length, 2)
  assert.deepEqual(plain(posts[1].body), { ids: ['ntf_d'], read: true })
})

const notice = (i: number, patch: Record<string, unknown> = {}) => ({ id: `ntf_${i}`, title: `Aviso ${i}`, body: 'x', kind: 'notice', createdAt: `2026-11-23T10:${String(59 - i).padStart(2, '0')}:00.000Z`, ...patch })

test('only what the page draws counts as seen: what waits behind «Ver todo» is not marked by a page that never showed it', () => {
  const { told } = notifications()
  const today = { notifications: Array.from({ length: 9 }, (_, i) => notice(i + 1, i === 7 ? { urgency: 'high' } : {})) }
  const folded = told(today)
  assert.equal(folded.lines.length, 9, 'the page still gets every line: it says how many there are')
  // Four lines are drawn: the urgent one (it goes first) and the three newest. The other five were never on screen.
  assert.deepEqual(folded.seen.sort(), ['ntf_1', 'ntf_2', 'ntf_3', 'ntf_8'])
  // Unfolded, the rest are drawn and seen.
  const open = told(today, true)
  assert.deepEqual(open.seen.sort(), ['ntf_4', 'ntf_5', 'ntf_6', 'ntf_7', 'ntf_9'])
})

test('today’s digest is a line of «Te aviso» with what it bundled, after what is urgent and until she ticks it', () => {
  const { mod, told } = notifications()
  const digest = { id: 'ntf_dig', title: 'Mientras dormías', body: 'Te esperaban 2 avisos', items: [{ kind: 'notice', id: 'n1', title: 'El abono caduca el viernes' }, { kind: 'routine', id: 'r1', title: 'Resumen de la semana' }], createdAt: '2026-11-23T07:00:00.000Z', read: false }
  const today = { notifications: [notice(1), notice(2, { urgency: 'high' })], digest }
  const { lines, seen } = told(today)
  assert.deepEqual(plain(lines.map((l: any) => l.id)), ['ntf_2', 'ntf_dig', 'ntf_1'])
  const row = lines[1]
  assert.equal(row.title, 'Mientras dormías')
  assert.deepEqual(plain(row.items), ['El abono caduca el viernes', 'Resumen de la semana'])
  assert.equal(row.still, true)
  assert.equal(row.body, '', 'its items say it: the summary sentence is not repeated')
  assert.ok(seen.includes('ntf_dig'), 'drawn here, it counts as seen (and what it bundled with it)')
  // A digest with nothing bundled (the morning brief's own words) says its body.
  assert.equal(told({ notifications: [], digest: { ...digest, id: 'ntf_dig2', items: [] } }).lines[0].body, 'Te esperaban 2 avisos')
  // Read on another device, or ticked here: it is no longer a line.
  assert.equal(told({ notifications: [], digest: { ...digest, read: true } }).lines.length, 0)
  mod.dismissNotice('ntf_dig')
  assert.equal(told({ notifications: [], digest }).lines.length, 0)
})

test('a handoff’s notice is not said twice while its bar is on the page', () => {
  const teToca = notice(1, { title: 'Te toca en tienda.example', thread: 'browser:cnv_1', conversationId: 'cnv_1', urgency: 'high' })
  const other = notice(2, { title: 'Te toca en banco.example', thread: 'browser:cnv_9', conversationId: 'cnv_9', urgency: 'high' })
  const held = notifications({ handoffs: [{ conversationId: 'cnv_1' }] })
  assert.deepEqual(plain(held.told({ notifications: [teToca, other] }).lines.map((l: any) => l.id)), ['ntf_2'])
  // No bar (the handoff of another device has not reached this page): the notice is the only place that says it.
  assert.deepEqual(plain(notifications().told({ notifications: [teToca, other] }).lines.map((l: any) => l.id)), ['ntf_1', 'ntf_2'])
  assert.equal(onItsBar({ thread: 'answer:cnv_1', conversationId: 'cnv_1' }, new Set(['cnv_1'])), false, 'only a handoff’s own notice')
})

test('an answer that waited in a chat reads as what Faro answered, with the chat under it', () => {
  const answer = readNotice({ id: 'ntf_a', kind: 'reply', title: 'Faro terminó', body: 'Ya hice el check-in: asiento 14A, ventanilla.', thread: 'answer:cnv_1', chat: 'Viaje a Tenerife', answers: 3, conversationId: 'cnv_1', agentId: 'agt_1', createdAt: '2026-11-23T09:54:00.000Z' })!
  assert.equal(answer.chat, 'Viaje a Tenerife')
  const line = toldLine(answer)
  assert.equal(line.title, 'Ya hice el check-in: asiento 14A, ventanilla.')
  assert.equal(line.body, '')
  assert.equal(line.where, 'Viaje a Tenerife', 'the chat says where; the sentence above is already Faro’s')
  assert.equal(line.answers, 3)
  assert.deepEqual(line.tap.target, { kind: 'conversation', agentId: 'agt_1', conversationId: 'cnv_1' })
  // A chat that cannot be named (incognito, gone) still says who; one answer alone says no number.
  assert.equal(toldLine({ ...answer, chat: undefined }).where, 'Faro terminó')
  assert.equal(toldLine(readNotice({ ...answer, answers: 1 } as any)!).answers, undefined)
  assert.equal(readNotice({ id: 'x', title: 't', answers: 'muchas' })!.answers, undefined)
  // A helper's result and an agent's own notice keep their own words: they are not «an answer in a chat».
  const helper = readNotice({ id: 'ntf_h', kind: 'reply', title: 'Otro: «comparar precios»', body: 'Hecho', conversationId: 'cnv_1', agentId: 'agt_1', createdAt: '' })!
  assert.deepEqual([toldLine(helper).title, toldLine(helper).body, toldLine(helper).where], ['Otro: «comparar precios»', 'Hecho', undefined])
  const own = readNotice({ id: 'ntf_n', title: 'Tu vuelo sale mañana', body: 'A las 9:40.', thread: 'answer:x', createdAt: '' })!
  assert.equal(toldLine(own).title, 'Tu vuelo sale mañana')
  // The name of a chat is outside text like any other: plain, and never long.
  const noisy = readNotice({ id: 'ntf_z', kind: 'reply', title: 'Faro terminó', body: 'x', thread: 'answer:c', chat: `  Viaje\n‮a Tenerife ${'muy '.repeat(40)}`, createdAt: '' })!
  assert.ok(noisy.chat!.length <= 60)
  assert.doesNotMatch(noisy.chat!, /[\n‮]/)
})

test('what asks for her attention goes first; the rest stays as it came', () => {
  const lines = [{ id: 'a', urgent: false }, { id: 'b', urgent: true }, { id: 'c', urgent: false }, { id: 'd', urgent: true }]
  assert.deepEqual(toldOrder(lines).map((l) => l.id), ['b', 'd', 'a', 'c'])
  assert.deepEqual(toldOrder([]), [])
})
