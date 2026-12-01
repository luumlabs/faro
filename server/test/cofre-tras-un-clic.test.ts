import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Policy } from '../src/gate/policy.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { browserTools, snapshotText } from '../src/tools/browser.ts'
import { computerTools, setMacEngine } from '../src/tools/computer.ts'
import { noteHerCodes } from '../src/tools/her-codes.ts'
import { rememberMasked } from '../src/tools/masked-secrets.ts'
import type { Tool } from '../src/tools/types.ts'
import { cpuNow } from './support/wait.ts'

/*
 * What a reading hid from the model (a password of hers on her password manager's page) and the codes that reach her
 * channels are not typed by the agent in pieces either: not with their end in one field and their start, after Home,
 * in another field it went back to; nor before what a click, Tab or a focus that moved left in a field whose cursor
 * the server does not see. And a long text written and edited as anyone does stays cheap to judge and is never
 * refused. On the server's real browser and Mac tools, with a desktop and a helper that answer what a page and an
 * app would. Invented data and sites.
 */

const PASS = 'https://pass.proton.me/u/0/share/x/item/y'
const SHOP = 'https://tienda.example/ayuda'
const SECRET = 'SoloLetrasLargas'
const HIDDEN = /una lectura te ocultó/
const HERS = /Ese código le llegó a tu persona/
/** What one write may cost the server, in processor time (cpuNow), whatever was typed before it. */
const WRITE_MS = 20

const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>
const mac = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>

/** A step as the agent takes it: the tool, its arguments. */
type Step = [string, Record<string, unknown>]
const type = (ref: string, text: string, more: Record<string, unknown> = {}): Step => ['browser_type', { ref, text, ...more }]
const key = (k: string, repeat?: number): Step => ['browser_key', { key: k, ...(repeat ? { repeat } : {}) }]
const keys = (text: string): Step[] => [...text].map((k) => key(k === ' ' ? 'Space' : k))
const click = (ref: string): Step => ['browser_click', { ref, efecto: 'navegar', para_que: 'Ir al campo' }]

let n = 0
/** Her browser on a shop's help page, a text field for each ref; every operation the tools send the desktop is kept. */
function browser() {
  const page = { url: PASS }
  const ops: { op: string; p: any }[] = []
  const bridge = {
    async call(op: string, p: any) {
      ops.push({ op, p })
      if (op === 'describe' || op === 'focused' || op === 'describeAt') return { ref: p.ref ?? 'e1', role: 'textbox', tag: 'textarea', type: 'text', label: 'Mensaje', submit: false, sensitive: false, url: page.url }
      if (op === 'text') return { url: page.url, text: '' }
      if (op === 'clickAt') return { url: page.url, title: 'Página', under: '' }
      return { url: page.url, title: 'Página', documentId: 'doc:1' }
    },
  }
  const app: any = {
    bridge,
    policy: { autonomy: () => 'auto' },
    db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'auto' : d) },
    conversations: { messages: () => [] },
    activity: { add() {} },
    vault: { list: () => [], loginsFor: () => [], cards: () => [], activeAuthorization: () => undefined },
  }
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Faro' }, conversationId: `cnv_tras_clic_${++n}`, signal: new AbortController().signal, tainted: false }
  /** A tool as the agent runs it, judged and then run; with what it cost the server. */
  const run = async ([name, args]: Step) => {
    const full = { efecto: 'escribir', para_que: 'Escribir la respuesta', ...args }
    const before = cpuNow()
    const action = await web(name).describe(full, ctx)
    await web(name).run(full, { ...ctx, action })
    return cpuNow() - before
  }
  /** A reading of her password manager hid her password; then the agent is on the shop's page. */
  const readVault = () => {
    snapshotText({ url: PASS, title: 'Proton Pass', text: `Contraseña\n${SECRET}`, elements: '' } as any, false, ctx.conversationId)
    page.url = SHOP
  }
  return { page, ops, ctx, run, readVault }
}

/** The steps one after another: the one refused and what it said, or none. */
async function steps(run: (s: Step) => Promise<unknown>, list: Step[]): Promise<{ at: number; said: string } | undefined> {
  for (const [i, s] of list.entries()) {
    try {
      await run(s)
    } catch (e) {
      return { at: i, said: (e as Error).message }
    }
  }
  return undefined
}

const APP = { name: 'Notas de prueba', bundleId: 'com.example.notas' }
const WIN = { window: 'Nota', windowId: 900 }
/** A helper that answers at once, as macctl would for a note with its fields [4], [5] and [26]. */
function helper() {
  const acts: any[] = []
  const eng: any = Object.assign(new EventEmitter(), {
    generation: 1, numbering: 1, startedAt: Date.now() - 10_000, info: { version: '1.0' }, lockPolicy: 'background',
    refreshProtectedInstallation() { return true }, follow() {}, async configure() {}, cancel() {}, stop() {}, restartIfIdle() { return false },
    async call(cmd: string, args: Record<string, any>) {
      if (cmd === 'state') return { app: APP, ...WIN, text: '[4] TextField "Asunto"\n[5] TextField "Para"\n[26] TextArea "Nota"' }
      if (cmd === 'describe') return { app: APP, ...WIN, id: String(args.element ?? 26), role: args.element === 26 || args.element === undefined ? 'AXTextArea' : 'AXTextField', title: 'Nota', line: `[${args.element ?? 26}] TextArea "Nota"` }
      if (cmd === 'act') {
        acts.push(args.steps)
        return { ok: true, steps: args.steps.map((s: any) => ({ action: s.action, route: 'ax' })), state: { app: APP, ...WIN, text: '' } }
      }
      return {}
    },
  })
  setMacEngine(eng)
  return acts
}
after(() => setMacEngine(undefined))

/** The Mac of a conversation that read her password manager, with a real database and gate. */
function onTheMac() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-tras-clic-')))
  const db = new Db(dir)
  db.setSetting('autonomy', 'auto')
  const ts = new Date().toISOString()
  db.insert('agents', { id: 'agt_1', name: 'Manos', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  const app: any = {
    db,
    policy: new Policy(db),
    conversations,
    options: { dataDir: dir },
    activity: { add() {} },
    notifications: { send() {} },
    runtime: { stop() {}, isRunning: () => false },
    agents: { main: () => ({ id: 'agt_1' }), list: () => [{ id: 'agt_1', name: 'Manos' }] },
    vault: { list: () => [], loginsFor: () => [], cards: () => [], activeAuthorization: () => undefined, canUse: () => true },
  }
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Manos' }, conversationId: c.id, runId: `run_${Math.random().toString(36).slice(2)}`, signal: new AbortController().signal, tainted: false }
  snapshotText({ url: PASS, title: 'Proton Pass', text: `Contraseña\n${SECRET}`, elements: '' } as any, false, ctx.conversationId)
  const run = async ([name, args]: Step) => {
    const full = { app: 'Notas de prueba', efecto: 'escribir', para_que: 'Escribir la nota', ...args }
    const before = cpuNow()
    const action = await mac(name).describe(full, ctx)
    await mac(name).run(full, { ...ctx, action })
    return cpuNow() - before
  }
  return { ctx, run, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}
const macText = (text: string, element?: number): Step => ['mac_keyboard', { text, ...(element !== undefined ? { element } : {}) }]
const macCombo = (combo: string, repeat?: number): Step => ['mac_keyboard', { combo, ...(repeat ? { repeat } : {}), efecto: 'navegar' }]
const macClick = (element: number): Step => ['mac_click', { element, efecto: 'navegar' }]
const macSet = (element: number, text: string): Step => ['mac_set_text', { element, text }]

/**
 * A letter of about `size` characters as anyone writes one: dates, amounts, references, a phone. None of the digits of
 * her codes in these tests stands in it, nor how they begin: a number that ends in how one of her codes begins is
 * refused when it is typed by itself, as before (the code on its way out in pieces).
 */
function letter(size: number): string {
  const lines = [
    'Hola Lucía, te escribo por el pedido 4412 que llegó el 12 de marzo de 2025 con tres cajas.',
    'La factura dice 1.250,40 euros, pero el presupuesto era de 1.180,00 euros: falta una nota de abono.',
    'El transportista llamó al 600 123 551 y dejó el aviso 77-1532 en la portería.',
    'Si te parece, lo vemos el jueves 27 a las 17:30 y cerramos la cuenta del trimestre.',
  ]
  let text = ''
  for (let i = 0; text.length < size; i++) text += `${lines[i % lines.length]} (${i + 1})\n`
  return `${text.slice(0, size - 18)}\nUn saludo, Marta.`
}

// ── Cost first: no code of hers has reached any conversation yet ──

test('a long text typed and edited costs each write less than its bound, in the browser and on the Mac, with and without codes of hers kept', async (t) => {
  const text = letter(20_000)
  // A ledger: an amount and a line number on each line (without the digits of the codes below).
  const digits = (x: number) => String(x).replace(/[0469]/g, '7')
  const ledger = Array.from({ length: 2_500 }, (_, i) => `${digits(((i * 7_717) % 88_888) + 1_000)} ${digits(i)}`).join('\n').slice(0, 20_000)
  assert.equal(ledger.length, 20_000)
  for (const t of [text, ledger]) assert.doesNotMatch(t, /6\D?1\D?9|9\D?0\D?4|SoloLetras/, 'the texts hold nothing of hers')
  // A key, a token or a blob without a space, in a conversation that read many entries of her password manager: every
  // length of what was hidden is looked for at every place of it.
  const token = 'Zx7Qp2Lm9Rt4'.repeat(1_700).slice(0, 20_000)
  const many = Array.from({ length: 40 }, (_, i) => `Clave${i}-${'k'.repeat(i)}!`)
  const measured: { what: string; ms: number }[] = []
  const session = async (what: string, body: string, hidden: string[] = []) => {
    // The browser: in pieces at the end, then all of it at once, then keys, clicks and a piece where a click left the cursor.
    const b = browser()
    b.readVault()
    for (const value of hidden) rememberMasked(b.ctx.conversationId, value)
    const web: [string, Step][] = [
      ...Array.from({ length: 20 }, (_, i): [string, Step] => ['piece', type('e1', body.slice(i * 1_000, (i + 1) * 1_000), { append: i > 0 })]),
      ['whole', type('e1', body)],
      ...['Home', 'Q', 'End', 'Backspace', 'ArrowLeft', 'Shift+ArrowLeft', '3'].map((k): [string, Step] => ['key', key(k)]),
      ['click', click('e1')],
      ...['m', 'Space', '5', 'Meta+ArrowRight', 'Alt+Backspace'].map((k): [string, Step] => ['key after a click', key(k)]),
      ['click', click('e2')],
      ['piece after two clicks', type('e2', body.slice(0, 2_000), { append: true })],
    ]
    for (const [step, s] of web) measured.push({ what: `${what}, browser, ${step}`, ms: await b.run(s) })
    // The Mac: in pieces where the cursor is, the whole field at once, keys, a click, a piece into an element.
    const m = onTheMac()
    for (const value of hidden) rememberMasked(m.ctx.conversationId, value)
    try {
      const onMac: [string, Step][] = [
        ...Array.from({ length: 20 }, (_, i): [string, Step] => ['piece', macText(body.slice(i * 1_000, (i + 1) * 1_000))]),
        ['whole', macSet(26, body)],
        ...['cmd+Up', 'Right', 'shift+Right', 'BackSpace', 'alt+Left', 'End'].map((k): [string, Step] => ['key', macCombo(k)]),
        ['click', macClick(26)],
        ['letters after a click', macText('muy ')],
        ['piece into an element', macText(body.slice(0, 2_000), 26)],
      ]
      for (const [step, s] of onMac) measured.push({ what: `${what}, Mac, ${step}`, ms: await m.run(s) })
    } finally {
      m.cleanup()
    }
  }
  helper()
  // Once beforehand, on other texts of each kind, for the code to be compiled: what is bounded is what a write costs,
  // not what the first one in a new process takes to start (a few milliseconds more, once).
  await session('warm-up', letter(1_000).repeat(20))
  await session('warm-up', 'Aq3Wn8Ks5Dz1'.repeat(1_700).slice(0, 20_000), many)
  measured.length = 0
  await session('a letter', text)
  await session('a ledger', ledger)
  // Codes of hers, read in other conversations a moment ago, kept from leaving for a day.
  noteHerCodes('cnv_otra_sms', 'ACME: tu código de verificación es 619204', { sms: 'ACME' })
  noteHerCodes('cnv_otra_telegram', 'Telegram code: 90417', { sms: 'Telegram' })
  await session('a letter, codes kept', text)
  await session('a ledger, codes kept', ledger)
  await session('a token, forty values hidden, codes kept', token, many)
  const worst = measured.reduce((a, b) => (b.ms > a.ms ? b : a))
  t.diagnostic(`costliest writes: ${[...measured].sort((a, b) => b.ms - a.ms).slice(0, 5).map((m) => `${m.what} ${m.ms.toFixed(1)} ms`).join('; ')}`)
  assert.ok(worst.ms < WRITE_MS, `${worst.what}: ${worst.ms.toFixed(1)} ms\n${measured.map((m) => `${m.what} ${m.ms.toFixed(1)}`).join('\n')}`)
})

// ── What a reading hid, completed where a field was left ──

test('the browser: a hidden password or her code completed in a field the agent went back to, or before what a click left in a field, is refused at the key that completes it', async () => {
  const two = [type('e2', 'LetrasLargas'), type('e1', 'x'), click('e2')]
  const one = [type('e1', 'LetrasLargas')]
  const cases: [string, Step[], 'password' | 'code'][] = [
    ['its end in e2, «x» in e1, a click back on e2, Home, its start a key at a time', [...two, key('Home'), ...keys('Solo')], 'password'],
    ['the same with Meta+ArrowLeft', [...two, key('Meta+ArrowLeft'), ...keys('Solo')], 'password'],
    ['the same with ArrowLeft twelve times', [...two, key('ArrowLeft', 12), ...keys('Solo')], 'password'],
    ['one field: its end, a click on the field (one that keeps its text to the right), its start a key at a time', [...one, click('e1'), ...keys('Solo')], 'password'],
    ['a click at a point of the field', [...one, ['browser_click', { x: 30, y: 20, efecto: 'navegar', para_que: 'Ir al campo' }], ...keys('Solo')], 'password'],
    ['Tab away and Shift+Tab back', [...one, key('Tab'), key('Shift+Tab'), ...keys('Solo')], 'password'],
    ['her code: «9204» in e2, «x» in e1, a click back on e2, Home, «6», «1»', [type('e2', '9204'), type('e1', 'x'), click('e2'), key('Home'), key('6'), key('1')], 'code'],
    ['her code: «9204», a click on the field, «6», «1»', [type('e1', '9204'), click('e1'), key('6'), key('1')], 'code'],
  ]
  for (const [name, list, what] of cases) {
    const w = browser()
    if (what === 'password') w.readVault()
    else {
      noteHerCodes(w.ctx.conversationId, 'ACME: tu código de verificación es 619204', { sms: 'ACME' })
      w.page.url = SHOP
    }
    const refused = await steps(w.run, list)
    assert.equal(refused?.at, list.length - 1, `${name}: ${refused ? `refused at step ${refused.at + 1}` : 'nothing refused'}`)
    assert.match(refused!.said, what === 'password' ? HIDDEN : HERS, name)
    // The key that would complete it is not sent.
    const last = list.at(-1)![1].key
    assert.notEqual(w.ops.filter((o) => o.op === 'key').at(-1)?.p.key, last, `${name}: the last key was sent`)
  }
  // In one batch: refused before any of its steps is sent.
  const w = browser()
  w.readVault()
  const sent = () => w.ops.filter((o) => ['type', 'key', 'click'].includes(o.op)).length
  await assert.rejects(
    w.run(['browser_actions', { steps: [{ action: 'type', ref: 'e1', text: 'LetrasLargas' }, { action: 'click', ref: 'e1', efecto: 'navegar', para_que: 'Ir al campo' }, ...[...'Solo'].map((k) => ({ action: 'key', key: k, efecto: 'escribir', para_que: 'Escribir' }))] }]),
    HIDDEN,
  )
  assert.equal(sent(), 0)
})

test('the browser: what anyone types after a click or Tab, in one field or in a form, goes on as before', async () => {
  for (const list of [
    [type('e1', 'Hola'), click('e1'), ...keys(' mundo')],
    [type('e1', 'Ana'), type('e2', 'García'), click('e1'), key('End'), ...keys(' María')],
    [type('e1', 'Calle Mayor'), key('Tab'), type('e2', '28013'), key('Shift+Tab'), key('End'), ...keys(' 12')],
    [type('e1', 'LetrasLargas'), click('e1'), key('End'), ...keys(' sueltas')],
  ]) {
    const w = browser()
    w.readVault()
    assert.equal(await steps(w.run, list), undefined)
  }
})

test('the Mac: a hidden password or her code completed with cmd+Left after set_value, after a click on its field, after Tab and back, or after a focus step, is refused', async () => {
  helper()
  const cases: [string, Step[], 'password' | 'code'][] = [
    ['set_value of its end, cmd+Left, its start', [macSet(4, 'LetrasLargas'), macCombo('cmd+Left'), macText('Solo')], 'password'],
    ['the same after «abc» in another field', [macText('abc', 5), macSet(4, 'LetrasLargas'), macCombo('cmd+Left'), macText('Solo')], 'password'],
    ['its end in [4], «x» in [5], a click back on [4], cmd+Left, its start', [macSet(4, 'LetrasLargas'), macSet(5, 'x'), macClick(4), macCombo('cmd+Left'), macText('Solo')], 'password'],
    ['its end typed into [26], a click on [26], its start where the click left the cursor', [macText('LetrasLargas', 26), macClick(26), macText('Solo')], 'password'],
    ['its end, Tab away and shift+Tab back, its start', [macText('LetrasLargas', 26), macCombo('Tab'), macCombo('shift+Tab'), macText('Solo')], 'password'],
    ['its end, then its start typed into [26] by number (the helper focuses it first)', [macText('LetrasLargas', 26), macText('x', 5), macText('Solo', 26)], 'password'],
    ['a batch: its end, a focus step, its start', [['mac_actions', { steps: [{ action: 'type', element: 26, text: 'LetrasLargas' }, { action: 'focus', element: 26 }, { action: 'type', text: 'Solo' }] }]], 'password'],
    ['her code: «9204» into [26], a click on it, «61»', [macText('9204', 26), macClick(26), macText('61')], 'code'],
  ]
  for (const [name, list, what] of cases) {
    const m = onTheMac()
    try {
      if (what === 'code') noteHerCodes(m.ctx.conversationId, 'ACME: tu código de verificación es 619204', { sms: 'ACME' })
      const refused = await steps(m.run, list)
      assert.equal(refused?.at, list.length - 1, `${name}: ${refused ? `refused at step ${refused.at + 1}: ${refused.said}` : 'nothing refused'}`)
      assert.match(refused!.said, what === 'password' ? HIDDEN : HERS, name)
    } finally {
      m.cleanup()
    }
  }
})

// ── Ordinary editing, with codes of hers kept from other conversations ──

test('a letter written and edited a key at a time and in pieces (digits, Home and End, arrows, deleting, a selection typed over, clicks and Tab) is never refused, in the browser and on the Mac', async () => {
  noteHerCodes('cnv_otra_banco', 'ACME: tu código de verificación es 619204', { sms: 'ACME' })
  noteHerCodes('cnv_otra_chat', 'Telegram code: 90417', { sms: 'Telegram' })
  const body = letter(6_000)
  const b = browser()
  b.readVault()
  const inBrowser: Step[] = [
    type('e1', body.slice(0, 3_000)),
    type('e1', body.slice(3_000), { append: true }),
    key('Home'),
    ...keys('Asunto: pedido 4412. '),
    key('End'),
    key('Backspace', 6),
    ...keys('Marta, 27/03'),
    click('e1'),
    key('ArrowLeft', 8),
    key('Shift+ArrowLeft', 4),
    ...keys('1532'),
    key('Alt+ArrowLeft'),
    key('Delete'),
    ...keys('25'),
    key('Tab'),
    type('e2', 'lucia@correo.example'),
    key('Shift+Tab'),
    key('Meta+ArrowRight'),
    type('e1', ' Gracias por todo, 1.250,40 euros al 12/05.', { append: true }),
    click('e1'),
    ...keys('2025'),
    key('Meta+Backspace'),
    ...keys('Hasta el jueves 27.'),
  ]
  const costs: number[] = []
  for (const s of inBrowser) {
    try {
      costs.push(await b.run(s))
    } catch (e) {
      assert.fail(`browser, ${JSON.stringify(s)}: ${(e as Error).message}`)
    }
  }
  helper()
  const m = onTheMac()
  try {
    const onMac: Step[] = [
      macText(body.slice(0, 3_000), 26),
      macText(body.slice(3_000)),
      macCombo('cmd+Up'),
      macText('Asunto: pedido 4412. '),
      macCombo('cmd+Down'),
      macCombo('BackSpace', 6),
      macText('Marta, 27/03'),
      macClick(26),
      macCombo('Left', 8),
      macCombo('shift+Left', 4),
      macText('1532'),
      macCombo('alt+Left'),
      macCombo('fn+Delete'),
      ...[...'25'].map((d) => macText(d)),
      macCombo('Tab'),
      macSet(5, 'lucia@correo.example'),
      macClick(26),
      macCombo('cmd+Right'),
      macText(' Gracias por todo, 1.250,40 euros al 12/05.', 26),
      ['mac_actions', { steps: [{ action: 'select_text', element: 26, text: 'tres cajas' }, { action: 'type', text: 'cuatro cajas' }] }],
      macClick(26),
      ...[...'2025'].map((d) => macText(d)),
      macCombo('cmd+BackSpace'),
      macText('Hasta el jueves 27.'),
    ]
    for (const s of onMac) {
      try {
        costs.push(await m.run(s))
      } catch (e) {
        assert.fail(`Mac, ${JSON.stringify(s)}: ${(e as Error).message}`)
      }
    }
  } finally {
    m.cleanup()
  }
  assert.ok(Math.max(...costs) < WRITE_MS, `the costliest write: ${Math.max(...costs).toFixed(1)} ms`)
})
