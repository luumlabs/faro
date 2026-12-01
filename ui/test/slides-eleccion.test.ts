import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import type { Slide } from '../src/components/chat/visual/types.ts'
import { t as text } from '../src/i18n/index.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { typeInto, withFields } from './support/fields.ts'
import { load } from './support/render.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * The question slides of a deck (chat/Slides.tsx ChoiceBlock) in a page: the ones with a card of their own (`ask`) and
 * the ones that answer in the conversation. Options and her own words, who may answer, and what the slide says after:
 * the same while the deck is on screen, when it is drawn again (a slide leaves the page and comes back, or is seen
 * large) and when the app is opened again, when only the conversation remembers. Invented questions only.
 */

type Choice = Extract<Slide, { layout: 'choice' }>
interface Msg {
  id: string
  role: 'user' | 'assistant'
  content: string
  failed?: boolean
  pending?: boolean
}
interface Ask {
  id: string
  status: string
  question: string
  why?: string
  conversationId: string
  replyPolicy?: string
  later?: boolean
  options: { id: string; label: string; recommended?: boolean }[]
}

/** What the device and the Mac are, here: the store of the page, and what was said to the Mac. */
interface Rig {
  state: { asks: Ask[]; messages: Record<string, Msg[]> }
  listeners: Set<() => void>
  answered: [string, unknown][]
  sent: [string, { text: string }][]
  failSend: boolean
  failAnswer: boolean
  /** Words the questions' module reads as a password (it holds them unless they go as she wrote them). */
  held: string
  count: number
  set(patch: Partial<Rig['state']>): void
}
const rig: Rig = {
  state: { asks: [], messages: {} },
  listeners: new Set(),
  answered: [],
  sent: [],
  failSend: false,
  failAnswer: false,
  held: '',
  count: 0,
  set(patch) {
    rig.state = { ...rig.state, ...patch }
    rig.listeners.forEach((l) => l())
  },
}
;(globalThis as unknown as { __slides: Rig }).__slides = rig

const STANDS = {
  'api/store.ts': `
    import { useSyncExternalStore } from 'react'
    const R = () => globalThis.__slides
    const subscribe = (cb) => { R().listeners.add(cb); return () => R().listeners.delete(cb) }
    export const useStore = (pick) => { const get = () => pick(R().state); return useSyncExternalStore(subscribe, get, get) }
    // As the store does: her words appear in the conversation at once (marked as not stored yet), then the Mac answers.
    export const sendMessage = async (cid, payload) => {
      const r = R()
      r.sent.push([cid, { text: payload.text }])
      const m = { id: 'local:' + ++r.count, role: 'user', content: payload.text, pending: true, ...(r.failSend ? { failed: true } : {}) }
      r.set({ messages: { ...r.state.messages, [cid]: [...(r.state.messages[cid] ?? []), m] } })
      return !r.failSend
    }
    // What the pictures and the reader of a deck ask of the store; no slide here uses them.
    export const getState = () => R().state
    export const setState = () => {}
    // A picture is asked for and never comes: its frame is drawn, which is all these tests look at.
    export const api = () => ({ get: async () => null, post: async () => ({}), on: () => () => {}, holdMedia: () => new Promise(() => {}), releaseMedia: () => {} })
    export const bump = () => {}
    export const toast = () => {}
  `,
  'api/asks.ts': `
    export const pendingNow = (a) => a.status === 'open' && (!a.later || a.replyPolicy === 'choice_only')
    // As api/asks.ts: her words that read as a password do not go, unless she sends them as she wrote them.
    export class LooksSecret extends Error {
      constructor(asWritten) { super('Esto parece una contraseña o un código, así que no lo he enviado.'); this.asWritten = asWritten }
    }
    export const answerAsk = async (id, choice) => {
      const r = globalThis.__slides
      if (r.held && choice.text === r.held && !choice.plain) throw new LooksSecret(true)
      r.answered.push([id, choice])
      if (r.failAnswer) throw new Error('El Mac no contestó')
    }
  `,
}

// api/platform.ts is reached by paths the stand-ins do not catch and reads the window when it is loaded: a bare one first.
Object.assign(globalThis, { window: { addEventListener() {}, removeEventListener() {} }, location: { search: '', hash: '', href: 'http://localhost/' } })

// The slides first, while node has no page (the language stays Spanish); then the page, then react-dom.
const { SlideBlock, sharesAnswers, VisualContext } = await load<{ SlideBlock: (p: object) => unknown; sharesAnswers: (s: Slide[], i: number) => boolean; VisualContext: { Provider: unknown } }>('test/support/chat-slides.ts', STANDS)
const dom = installDom()
withFields(dom)
withWindowAsks(dom)
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const fire = (el: FakeElement, type: string) => el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true }))
const words = (el: FakeElement) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
const piece = () => null

/**
 * Ids for one test. What she answers is kept for the session by slide (its message and its question), so no two tests
 * share them.
 */
let serial = 0
function scene() {
  const n = ++serial
  const msg = `msg_${n}`
  const cnv = `cnv_${n}`
  return {
    msg,
    cnv,
    ask: `ask_${n}`,
    /** The conversation: Faro's message that showed the deck, then what was said after it. */
    chat: (...after: Msg[]) => ({ messages: { [cnv]: [{ id: msg, role: 'assistant' as const, content: '' }, ...after] } }),
  }
}
const said = (content: string, over: Partial<Msg> = {}): Msg => ({ id: `u_${++serial}`, role: 'user', content, ...over })

/** A deck's slide as the conversation draws it: inside the message that showed it. */
function slide(content: Choice, msg: string, twin = false): ReactNode {
  return createElement(VisualContext.Provider as never, { value: { id: msg, createdAt: '2026-11-22T00:00:00Z' } }, createElement(SlideBlock as never, { slide: content, locale: 'es', piece, twin }))
}

function reset(state: Partial<Rig['state']> = {}) {
  rig.state = { asks: [], messages: {}, ...state }
  rig.listeners.clear()
  rig.answered.length = 0
  rig.sent.length = 0
  rig.failSend = rig.failAnswer = false
  rig.held = ''
}

async function mount(t: TestContext, node: ReactNode) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(node))
  await settle()
  const leave = () => {
    root.unmount()
    host.parentNode?.removeChild(host)
  }
  t.after(leave)
  return {
    host,
    leave,
    options: () => host.querySelectorAll('.slide-choice-opt'),
    field: () => host.querySelector('.slide-choice-input'),
    form: () => host.querySelector('form'),
    say: () => host.querySelector('.slide-choice-done'),
    /** Whether each option can be pressed (a button) or only read. */
    pressable: () => host.querySelectorAll('.slide-choice-opt').map((o) => o.tagName === 'BUTTON'),
  }
}
async function send(view: Awaited<ReturnType<typeof mount>>, what: string) {
  typeInto(view.field()!, what)
  await settle()
  fire(view.form()!, 'submit')
  await settle()
}

// ── A question with a card of its own ─────────────────────────────────────────────────────────────────────────────────

const ask = (id: string, over: Partial<Ask> = {}): Ask => ({
  id,
  status: 'open',
  question: '¿Cómo seguimos?',
  why: 'Para ajustar el nivel de detalle.',
  conversationId: 'cnv_1',
  options: [{ id: 'opt_a', label: 'Resumen breve', recommended: true }, { id: 'opt_b', label: 'Informe largo' }],
  ...over,
})
/** The slide that goes with `ask`: it adds the detail under each option. */
const linked = (id: string): Choice => ({
  layout: 'choice',
  title: '¿Cómo seguimos?',
  subtitle: 'Elige o escribe',
  ask: id,
  options: [{ id: 'opt_a', label: 'Resumen breve', detail: '3 láminas con lo esencial', recommended: true }, { id: 'opt_b', label: 'Informe largo', detail: 'Con todas las tablas' }],
})
const REVIEW = [{ id: 'vault-apply', label: 'Aplicar' }, { id: 'vault-decline', label: 'Rechazar' }]

test('an open question: its options carry the slide\'s detail, the recommended one first, and she may also write', async (t) => {
  const s = scene()
  reset({ asks: [ask(s.ask)] })
  const view = await mount(t, slide(linked(s.ask), s.msg))
  const options = view.options()
  assert.equal(options.length, 2)
  assert.match(words(options[0]!), /Resumen breve.*Recomendada.*3 láminas con lo esencial/)
  assert.match(words(options[1]!), /Informe largo.*Con todas las tablas/)
  assert.deepEqual(view.pressable(), [true, true], 'each one can be pressed')
  assert.equal(view.field()?.getAttribute('placeholder'), text('visual.oDiselo'))
  // Their look: each option has its ring drawn by hand (silent), the advised one says so in words of its own and not in
  // capitals, and the arrow that sends her words is a drawing named by its word.
  for (const o of options) {
    const mark = o.querySelector('.slide-choice-mark')!
    assert.equal(mark.getAttribute('aria-hidden'), 'true', 'the ring says nothing: the words do')
    assert.equal(mark.querySelectorAll('path').length, 1, 'an open ring: one line of ink, nothing washed')
  }
  const advised = options[0]!.querySelector('.slide-choice-rec')!
  assert.equal(advised.textContent, text('visual.recomendada'))
  assert.equal(advised.getAttribute('class'), 'slide-choice-rec', 'a word in italics, not the label that capitals make')
  assert.equal(options[1]!.querySelector('.slide-choice-rec'), null)
  const send = view.host.querySelector('.slide-choice-send')!
  assert.equal(send.getAttribute('aria-label'), text('visual.enviarRespuesta'))
  assert.equal(send.textContent, '', 'no word is drawn on it')
  assert.ok(send.querySelector('svg path'), 'its arrow is a drawing')
})

test('pressing an option answers that question with it, and the slide says what she chose', async (t) => {
  const s = scene()
  reset({ asks: [ask(s.ask)] })
  const view = await mount(t, slide(linked(s.ask), s.msg))
  fire(view.options()[1]!, 'click')
  await settle()
  assert.deepEqual(rig.answered, [[s.ask, { option: 'opt_b' }]])
  assert.match(words(view.say()!), /Elegiste «Informe largo»/)
  assert.deepEqual(view.pressable(), [false, false], 'answered: nothing left to press')
  assert.equal(view.field(), null)
  // What she chose: its ring over the sea with a tick that writes itself; the one she did not, its open ring as before.
  const [other, picked] = view.options().map((o) => o.querySelector('.slide-choice-mark')!)
  assert.equal(other!.querySelectorAll('path').length, 1)
  assert.ok(picked!.querySelectorAll('path').length > 1, 'a wash under its ring, and the tick')
  assert.equal(picked!.querySelectorAll('path').filter((p) => (p.getAttribute('class') ?? '').includes('ex-write')).length, 1, 'only the tick writes itself in')
  assert.ok(view.say()!.querySelector('.slide-mark[data-mark="stepDone"]'), 'and what it says is marked with the sea and its tick')
})

test('her own words answer the question too', async (t) => {
  const s = scene()
  reset({ asks: [ask(s.ask)] })
  const view = await mount(t, slide(linked(s.ask), s.msg))
  await send(view, '  Solo costes y fechas  ')
  assert.deepEqual(rig.answered, [[s.ask, { text: 'Solo costes y fechas' }]])
  assert.match(words(view.say()!), /Respondiste: «Solo costes y fechas»/)
})

test('her words that read as a password stay in the field, and the sentence that says so sends them as written', async (t) => {
  const s = scene()
  reset({ asks: [ask(s.ask)] })
  rig.held = 'la nueva es Gato2024'
  const view = await mount(t, slide(linked(s.ask), s.msg))
  await send(view, 'la nueva es Gato2024')
  assert.deepEqual(rig.answered, [], 'they did not go')
  assert.equal((view.field() as unknown as { value: string }).value, 'la nueva es Gato2024', 'they stay in the field')
  const action = view.host.querySelectorAll('.ask-error button').find((b) => words(b) === text('chat.enviarTalCual'))
  assert.ok(action, 'the sentence offers to send them as written')
  fire(action!, 'click')
  await settle()
  assert.deepEqual(rig.answered, [[s.ask, { text: 'la nueva es Gato2024', plain: true }]])
  assert.match(words(view.say()!), /Respondiste: «la nueva es Gato2024»/)
})

test('a Mac that does not answer leaves the question open, with its own sentence', async (t) => {
  const s = scene()
  reset({ asks: [ask(s.ask)] })
  rig.failAnswer = true
  const view = await mount(t, slide(linked(s.ask), s.msg))
  fire(view.options()[0]!, 'click')
  await settle()
  assert.match(words(view.host), /El Mac no contestó/)
  assert.equal(view.say(), null, 'not taken as answered')
  assert.deepEqual(view.pressable(), [true, true], 'she can try again')
})

test('a question that takes only its buttons has no field; one that touches her Cofre sends her to its card', async (t) => {
  const s = scene()
  reset({ asks: [ask(s.ask, { replyPolicy: 'choice_only' })] })
  const only = await mount(t, slide(linked(s.ask), s.msg))
  assert.equal(only.options().length, 2)
  assert.equal(only.field(), null, 'only its buttons')

  const v = scene()
  reset({ asks: [ask(v.ask, { options: REVIEW })] })
  const review = await mount(t, slide({ ...linked(v.ask), options: REVIEW }, v.msg))
  assert.match(words(review.host), /revisar cada cambio/i)
  assert.equal(review.host.querySelectorAll('button').length, 0)
})

test('before its question has arrived, a slide that may touch the Cofre is closed, and no other one takes words', async (t) => {
  const s = scene()
  reset()
  const open = await mount(t, slide({ ...linked(s.ask), state: { status: 'open' } } as Choice, s.msg))
  assert.equal(open.field(), null, 'no field until the question itself says its words are welcome')

  const v = scene()
  const closed = await mount(t, slide({ ...linked(v.ask), options: REVIEW }, v.msg))
  assert.match(words(closed.host), /revisar cada cambio/i)
  assert.equal(closed.host.querySelectorAll('button').length, 0)
})

test('a question answered while the app was closed says what she wrote, as she wrote it', async (t) => {
  const s = scene()
  reset()
  const view = await mount(t, slide({ ...linked(s.ask), state: { status: 'answered', text: 'Prefiero el martes' } } as Choice, s.msg))
  assert.match(words(view.say()!), /Respondiste: «Prefiero el martes»/)
})

// ── A question answered in the conversation ───────────────────────────────────────────────────────────────────────────

const tone: Choice = { layout: 'choice', title: '¿Qué tono prefieres?', options: [{ label: 'Directo', detail: 'Frases cortas', recommended: true }, { label: 'Cercano', detail: 'Más conversacional' }] }

test('without a card of its own, pressing an option says it in the conversation, and once', async (t) => {
  const s = scene()
  reset(s.chat())
  const view = await mount(t, slide(tone, s.msg))
  assert.equal(view.options().length, 2)
  assert.deepEqual(view.pressable(), [true, true], 'she may answer in the conversation')
  fire(view.options()[0]!, 'click')
  fire(view.options()[0]!, 'click')
  assert.equal(rig.sent.length, 1, 'a second press in the same moment is nothing')
  await settle()
  assert.deepEqual(rig.sent, [[s.cnv, { text: 'Directo' }]])
  assert.match(words(view.say()!), /Elegiste «Directo»/)
  assert.deepEqual(view.pressable(), [false, false])
})

test('her words go to the conversation as they are, and the slide says so', async (t) => {
  const s = scene()
  reset(s.chat())
  const view = await mount(t, slide(tone, s.msg))
  await send(view, 'Formal pero cálido')
  assert.deepEqual(rig.sent, [[s.cnv, { text: 'Formal pero cálido' }]])
  assert.match(words(view.say()!), /Respondiste: «Formal pero cálido»/)
})

test('while a question of the conversation holds it to its buttons, nothing here sends words', async (t) => {
  const s = scene()
  reset({ ...s.chat(), asks: [ask(`lock_${s.ask}`, { replyPolicy: 'choice_only', conversationId: s.cnv, options: [{ id: 'a', label: 'A' }] })] })
  const view = await mount(t, slide(tone, s.msg))
  assert.deepEqual(view.pressable(), [false, false])
  assert.equal(view.field(), null)
})

test('a message that did not reach the Mac leaves the slide open, with its sentence', async (t) => {
  const s = scene()
  reset(s.chat())
  rig.failSend = true
  const view = await mount(t, slide(tone, s.msg))
  fire(view.options()[1]!, 'click')
  await settle()
  assert.match(words(view.host), new RegExp(text('chat.noPudeResponder')))
  assert.equal(view.say(), null)
  assert.equal(view.pressable()[1], true, 'she can press it again')
})

test('a slide that leaves the page and comes back (a long deck, or the large view) is still answered', async (t) => {
  const s = scene()
  reset(s.chat())
  const first = await mount(t, slide(tone, s.msg))
  fire(first.options()[1]!, 'click')
  await settle()
  first.leave()
  const again = await mount(t, slide(tone, s.msg))
  assert.match(words(again.say()!), /Elegiste «Cercano»/)
  assert.deepEqual(again.pressable(), [false, false], 'nothing left to press')

  // Her own words are only in the page: they are kept for as long as it is open.
  const n = scene()
  reset(n.chat())
  const free = await mount(t, slide(tone, n.msg))
  await send(free, 'Sin prisa')
  free.leave()
  const back = await mount(t, slide(tone, n.msg))
  assert.match(words(back.say()!), /Respondiste: «Sin prisa»/)
})

// ── Opened again: only the conversation remembers ─────────────────────────────────────────────────────────────────────

test('opened again, a question already answered in the conversation is answered, not offered once more', async (t) => {
  const s = scene()
  reset(s.chat(said(' cercano '), { id: 'a1', role: 'assistant', content: 'Hecho' }))
  const view = await mount(t, slide(tone, s.msg))
  assert.match(words(view.say()!), /Elegiste «Cercano»/, 'her words were one of its options, whatever their case')
  assert.deepEqual(view.pressable(), [false, false], 'no way to send it a second time')
  assert.equal(view.field(), null)
  assert.ok(view.options()[1]!.className.includes('is-chosen'))
})

test('only what she said after the slide, and only a message that reached the Mac, answers it', async (t) => {
  // Before the slide was shown, the same words mean nothing here.
  const s = scene()
  reset({ messages: { [s.cnv]: [said('Directo'), { id: s.msg, role: 'assistant', content: '' }] } })
  const before = await mount(t, slide(tone, s.msg))
  assert.equal(before.say(), null)
  assert.equal(before.pressable()[0], true)

  // A message that failed can be tried again: it is not an answer.
  const f = scene()
  reset(f.chat(said('Directo', { failed: true })))
  const failed = await mount(t, slide(tone, f.msg))
  assert.equal(failed.say(), null)
  assert.equal(failed.pressable()[0], true)

  // Words that are not one of its options are hers, and the slide is still open.
  const o = scene()
  reset(o.chat(said('Prefiero algo intermedio'), { id: 'a2', role: 'assistant', content: 'Directo' }))
  const other = await mount(t, slide(tone, o.msg))
  assert.equal(other.say(), null, 'neither Faro\'s words nor hers elsewhere')
  assert.equal(other.pressable()[0], true)
})

test('her first message after the slide decides: what she says later, to something else, does not answer it', async (t) => {
  // She passed the question by, and much later said «No» to another thing Faro asked in plain words.
  const yesno: Choice = { layout: 'choice', title: '¿Lo guardo?', options: [{ label: 'Sí' }, { label: 'No' }] }
  const s = scene()
  reset(s.chat(said('Antes dime cuánto ocupa'), { id: 'a3', role: 'assistant', content: 'Unos 2 MB. ¿Te lo resumo también?' }, said('No')))
  const passed = await mount(t, slide(yesno, s.msg))
  assert.equal(passed.say(), null, 'her «No» was for the summary, not for this slide')
  assert.deepEqual(passed.pressable(), [true, true], 'and it can still be answered')

  // Faro's own closing words after the deck are part of the same turn: her answer right after them is the slide's.
  const c = scene()
  reset(c.chat({ id: 'a4', role: 'assistant', content: 'Elige el que prefieras.' }, said('Cercano')))
  const closing = await mount(t, slide(tone, c.msg))
  assert.match(words(closing.say()!), /Elegiste «Cercano»/)
})

test('a later question with the same answers is the one she answered, not the earlier one', async (t) => {
  const n = ++serial
  const first = `msg_first_${n}`
  const later = `msg_later_${n}`
  const deck = { v: 1, kind: 'deck', locale: 'es', deck: { slides: [tone] } }
  reset({
    messages: {
      [`cnv_two_${n}`]: [
        { id: first, role: 'assistant', content: '', visual: deck },
        { id: `a_${n}`, role: 'assistant', content: 'Y para el segundo texto:' },
        { id: later, role: 'assistant', content: '', visual: deck },
        said('Cercano'),
      ] as Msg[],
    },
  })
  const earlier = await mount(t, slide(tone, first))
  const second = await mount(t, slide(tone, later))
  assert.match(words(second.say()!), /Elegiste «Cercano»/, 'the one right before her words')
  assert.equal(earlier.say(), null, 'the earlier one was never answered')
  assert.equal(earlier.pressable()[0], true)
})

test('two questions of one deck with the same answers are never taken from her words', async (t) => {
  const second: Choice = { ...tone, title: '¿Y el tono del cierre?' }
  const deck: Slide[] = [tone, { layout: 'title', title: 'Pausa' } as Slide, second]
  assert.deepEqual([0, 1, 2].map((i) => sharesAnswers(deck, i)), [true, false, true])
  assert.equal(sharesAnswers([tone, { ...second, ask: 'ask_9' }], 0), false, 'a question with a card of its own has its own answer')
  assert.equal(sharesAnswers([tone, { ...second, options: [{ label: 'Otro' }] }], 0), false)
  assert.equal(sharesAnswers([tone, { ...second, options: [{ label: ' cercano ' }, { label: 'DIRECTO' }] }], 0), true, 'the same words, in any order or case')

  const s = scene()
  reset(s.chat(said('Directo')))
  const view = await mount(t, slide(tone, s.msg, true))
  assert.equal(view.say(), null, 'which of the two did she answer? the slide does not guess')
  assert.equal(view.pressable()[0], true)
})

// ── Every layout, drawn ───────────────────────────────────────────────────────────────────────────────────────────────

test('every design of a slide is drawn with its own parts', async (t) => {
  const stub = (chart: { title?: string }) => createElement('i', { className: 'piece' }, chart.title)
  const draw = async (content: Slide) => (await mount(t, createElement(SlideBlock as never, { slide: content, locale: 'es', piece: stub }) as ReactNode)).host
  const part = (host: FakeElement, selector: string) => host.querySelector(selector)

  const split = await draw({ layout: 'split', title: 'Ventas del mes', side: 'left', text: 'Subida en **marzo**.', metrics: [{ label: 'Ingresos', value: 4200, trend: [10, 20, 42] }], bullets: [{ text: 'Nuevo canal' }], chart: { type: 'bar', title: 'Barras', labels: ['A'], series: [{ name: 'x', values: [1] }] }, takeaway: 'Sigue al alza.' } as Slide)
  assert.equal(part(split, '.slide-split')?.getAttribute('data-side'), 'left')
  assert.equal(part(split, '.slide-split-text strong')?.textContent, 'marzo', 'its bold')
  assert.equal(part(split, '.slide-split-media .piece')?.textContent, 'Barras', 'the chart is the board\'s drawing of it')
  assert.ok(part(split, '.slide-trend'), 'the figure\'s line of ink')
  const plain = await draw({ layout: 'split', title: 'Fachada', text: 'Luz de mañana' } as Slide)
  assert.equal(part(plain, '.slide-split')?.getAttribute('data-side'), 'right', 'on the right unless it says otherwise')

  const cards = await draw({ layout: 'cards', title: 'Pilares', items: [{ title: 'Claridad', badge: 'BASE', value: 98, tone: 'good' }, { title: 'Ritmo', bullets: ['Papel', 'Tinta'], tone: 'accent' }], takeaway: 'Equilibrio.' } as Slide)
  assert.equal(part(cards, '.slide-cards')?.getAttribute('data-n'), '2')
  assert.equal(cards.querySelectorAll('.slide-card').map((c) => c.getAttribute('data-tone')).join(), 'good,accent')
  assert.equal(part(cards, '.vis-take')?.textContent, 'Equilibrio.')

  const steps = await draw({ layout: 'steps', title: 'Despliegue', style: 'track', items: [{ title: 'Diseño', status: 'done', date: 'Sem 1' }, { title: 'Pruebas', status: 'doing' }, { title: 'Bloqueo', status: 'blocked' }] } as Slide)
  assert.equal(part(steps, '.slide-steps-box .track')?.getAttribute('data-across'), '', 'a track runs across when it fits')
  assert.equal(steps.querySelectorAll('.track li[data-state]').map((li) => li.getAttribute('data-state')).join(), 'done,doing,blocked')
  assert.match(words(part(steps, '[data-state="blocked"]')!), new RegExp(text('chat.vBloqueado')), 'a blocked step says so in words')

  const versus = await draw({ layout: 'versus', title: 'Comparativa', left: { heading: 'Antes', metric: '40 min' }, right: { heading: 'Después', metric: '5 min', highlight: true }, verdict: '8× más rápido.' } as Slide)
  assert.equal(versus.querySelectorAll('.slide-versus-side').length, 2)
  assert.ok(part(versus, '.slide-versus-side.highlight'))
  assert.equal(part(versus, '.slide-versus-verdict')?.textContent, '8× más rápido.')

  const callout = await draw({ layout: 'callout', kicker: 'TESIS', title: 'Una decisión por lámina', body: 'El ruido oculta lo importante.', tone: 'accent', source: 'Guía editorial' } as Slide)
  assert.equal(part(callout, '.slide-callout-frame')?.getAttribute('data-tone'), 'accent')
  assert.equal(part(callout, '.slide-source')?.textContent, 'Guía editorial', 'where it comes from, in plain words (not in capitals)')

  const gallery = await draw({ layout: 'gallery', title: 'Muestras', images: [{ image: 'img_a1', caption: 'Acuarela' }] } as Slide)
  assert.match(words(gallery), /Muestras/)
  assert.match(words(gallery), /Acuarela/, 'a picture keeps its caption')
  const photo = await draw({ layout: 'split', title: 'Fachada', image: 'img_foto1', caption: 'Luz de mañana' } as Slide)
  assert.ok(part(photo, '.slide-split-media .slide-photo'), 'a slide with a picture sets it beside its words')
  const links = await draw({ layout: 'links', title: 'Fuentes', items: [{ url: 'https://noticias.example/a', title: 'Informe', site: 'noticias.example' }] } as Slide)
  assert.match(words(links), /Informe/)
  assert.match(words(links), /noticias\.example/)
  const nobody = await draw({ layout: 'unheard' } as unknown as Slide)
  assert.ok(part(nobody, '.slide'), 'a design nobody knows is an empty sheet')
})
