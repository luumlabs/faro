import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { clickProbe, multiline, pageLib, setValue, typedCheck, typePrep } from '../src/agent-page.ts'
import { loadAgentBrowser } from './support/agent-browser-vm.ts'
import { Field } from './support/pagina-de-un-campo.ts'
import { browserTools, snapshotText } from '../../server/src/tools/browser.ts'
import { noteHerCodes } from '../../server/src/tools/her-codes.ts'

/*
 * The server does not see where a click leaves the cursor in a field, nor which field the keys go to after it: what
 * a reading hid from the model, or a code of hers, completed there a key at a time is still refused, and the field
 * never holds it. The desktop's real AgentBrowser and page code, the server's real tools; only Chromium is stood in
 * for, by fields that share a focus and a click that, as in Chromium, focuses the field and puts the cursor where it
 * lands. Invented data.
 */

const PASS = 'https://pass.proton.me/u/0/share/x/item/y'
const SHOP = 'https://tienda.example/ayuda'
const SECRET = 'SoloLetrasLargas'
const web = (name: string) => browserTools.find((t: any) => t.name === name) as any
const CHAR = 8

/** A one-line field at its own place on the page; `align`: where its text sits (a right-aligned amount box). */
class PlacedField extends Field {
  rect: { left: number; top: number; right: number; bottom: number }
  align: 'left' | 'right'
  constructor(rect: { left: number; top: number; right: number; bottom: number }, align: 'left' | 'right' = 'left') {
    super()
    this.rect = rect
    this.align = align
  }
  getBoundingClientRect() {
    const r = this.rect
    return { ...r, width: r.right - r.left, height: r.bottom - r.top }
  }
  /** A mouse press at x: focus, and the cursor at the nearest boundary between characters (Chromium). */
  clickAt(x: number) {
    this.focus()
    const len = this.value.length
    const start = this.align === 'left' ? this.rect.left + 2 : this.rect.right - 2 - len * CHAR
    const at = Math.max(0, Math.min(len, Math.round((x - start) / CHAR)))
    this.setSelectionRange(at, at)
  }
}

let n = 0
async function page(fields: Record<string, PlacedField>) {
  const all = Object.values(fields)
  const shared = { activeElement: null as unknown }
  for (const f of all) (f as any).root = shared
  const at = (x: number, y: number) => all.find((f) => x >= f.rect.left && x <= f.rect.right && y >= f.rect.top && y <= f.rect.bottom) ?? null
  const L = { ...(pageLib() as any), findRef: (ref: string) => fields[ref] ?? null, deepHit: at, reaches: (el: unknown, hit: unknown) => el === hit, describeShort: () => 'textbox «Importe»' }
  const { context, Socket } = loadAgentBrowser({ typePrep, setValue, typedCheck, multiline, clickProbe })
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  const conversationId = `cnv_tras_clic_${++n}`
  const s = browser.session(conversationId, 'synthetic')
  s.control = 'agent'
  const wc = s.win.webContents
  const go = (to: string) => void (wc.url = wc.mainFrame.url = to)
  go(PASS)
  const focused = () => shared.activeElement as PlacedField | null
  wc.sendInputEvent = (e: { type: string; keyCode: string }) => {
    const f = focused()
    if (!f) return
    if (e.type === 'char') return e.keyCode !== '\r' && f.insert(e.keyCode)
    if (e.type === 'keyDown') f.press(e.keyCode)
  }
  wc.insertText = async (text: string) => focused()?.insert(text)
  browser.target = (_wc: unknown, ref: string) => ({ frame: wc.mainFrame, ref })
  browser.assertDocument = () => {}
  browser.pointCursor = async () => {}
  browser.settle = async () => {}
  browser.scrollStill = async () => {}
  browser.requireConnectionControl = async () => {}
  browser.press = async (_wc: unknown, point: { x: number; y: number }) => void at(point.x, point.y)?.clickAt(point.x)
  browser.pressSeen = async () => true
  browser.here = () => ({ url: wc.url, title: 'Página' })
  browser.exec = async (_frame: unknown, script: { fn: unknown; args: any }) => {
    if (typeof script.fn === 'function') return script.fn(L, script.args)
    if (script.fn === 'connectionProbe') return { tag: 'input', type: 'text', role: 'textbox', label: 'Importe', sensitive: false, code: false }
    return null
  }
  const desktop = async (op: string, params: Record<string, unknown>) => {
    const id = randomUUID()
    await socket.receive({ id, op, params })
    const reply = socket.sent.find((m: { id: string }) => m.id === id)
    if (reply?.error) throw new Error(reply.error)
    return reply?.result
  }
  const bridge = {
    async call(op: string, p: any) {
      if (op === 'type' || op === 'key' || op === 'click') return desktop(op, p)
      if (op === 'describe' || op === 'focused') return { ref: p.ref ?? 'e1', role: 'textbox', tag: 'input', type: 'text', label: 'Importe', submit: false, sensitive: false, url: wc.url }
      if (op === 'snapshot') return { url: wc.url, title: 'Página', text: '', elements: '' }
      return { url: wc.url, title: 'Página' }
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
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Faro' }, conversationId, signal: new AbortController().signal, tainted: false }
  const run = async (name: string, args: Record<string, unknown>) => {
    const action = await web(name).describe(args, ctx)
    return web(name).run(args, { ...ctx, action })
  }
  const type = (ref: string, text: string) => run('browser_type', { ref, text, efecto: 'escribir', para_que: 'Escribir en el formulario' })
  const key = (k: string, repeat?: number) => run('browser_key', { key: k, ...(repeat ? { repeat } : {}), efecto: k.length === 1 ? 'escribir' : 'navegar', para_que: 'Escribir en el formulario' })
  const click = (ref: string) => run('browser_click', { ref, efecto: 'navegar', para_que: 'Ir al campo' })
  const readVault = () => {
    snapshotText({ url: PASS, title: 'Proton Pass', text: `Contraseña\n${SECRET}`, elements: '' } as any, false, conversationId)
    go(SHOP)
  }
  return { conversationId, readVault, go, type, key, click }
}

/** Runs `steps` until one is refused: what it said, or '' when none was. */
async function until(steps: (() => Promise<unknown>)[]): Promise<string> {
  for (const step of steps) {
    try {
      await step()
    } catch (e) {
      return (e as Error).message
    }
  }
  return ''
}

test('a right-aligned field: its end typed, a click on the field (the cursor lands before the text), its start with keys: refused, and the field never holds it', async () => {
  const f = new PlacedField({ left: 10, top: 10, right: 310, bottom: 40 }, 'right')
  const w = await page({ e1: f })
  w.readVault()
  const said = await until([() => w.type('e1', 'LetrasLargas'), () => w.click('e1'), ...[...'Solo'].map((k) => () => w.key(k))])
  assert.match(said, /una lectura te ocultó/)
  assert.ok(!f.held.includes(SECRET), `the field held: ${f.held.join(' | ')}`)
  assert.equal(f.value, 'SolLetrasLargas', 'the keys before the last one went where the click left the cursor')
})

test('two fields: the end in e2, anything in e1, a click back on e2, Home, its start with keys: refused, and e2 never holds it', async () => {
  const a = new PlacedField({ left: 10, top: 10, right: 310, bottom: 40 })
  const b = new PlacedField({ left: 10, top: 60, right: 310, bottom: 90 })
  const w = await page({ e1: a, e2: b })
  w.readVault()
  const said = await until([() => w.type('e2', 'LetrasLargas'), () => w.type('e1', 'x'), () => w.click('e2'), () => w.key('Home'), ...[...'Solo'].map((k) => () => w.key(k))])
  assert.match(said, /una lectura te ocultó/)
  assert.ok(!b.held.includes(SECRET), `e2 held: ${b.held.join(' | ')}`)
})

test('two fields and one of her codes: «9204» in e2, «x» in e1, a click back on e2, Home, «6», «1»: refused, and e2 never holds it', async () => {
  const a = new PlacedField({ left: 10, top: 10, right: 310, bottom: 40 })
  const b = new PlacedField({ left: 10, top: 60, right: 310, bottom: 90 })
  const w = await page({ e1: a, e2: b })
  noteHerCodes(w.conversationId, 'ACME: tu código de verificación es 619204', { sms: 'ACME' })
  w.go(SHOP)
  const said = await until([() => w.type('e2', '9204'), () => w.type('e1', 'x'), () => w.click('e2'), () => w.key('Home'), () => w.key('6'), () => w.key('1')])
  assert.match(said, /Ese código le llegó a tu persona/)
  assert.ok(!b.held.includes('619204'), `e2 held: ${b.held.join(' | ')}`)
})

test('what anyone types after a click goes where the click left the cursor, as before', async () => {
  const f = new PlacedField({ left: 10, top: 10, right: 310, bottom: 40 }, 'right')
  const w = await page({ e1: f })
  w.readVault()
  const said = await until([() => w.type('e1', 'mundo'), () => w.click('e1'), ...[...'hola'].map((k) => () => w.key(k)), () => w.key('Space')])
  assert.equal(said, '')
  assert.equal(f.value, 'hola mundo')
})
