import { randomUUID } from 'node:crypto'
import { clickProbe, multiline, pageLib, setValue, typedCheck, typePrep } from '../../src/agent-page.ts'
import { loadAgentBrowser } from './agent-browser-vm.ts'
import { browserTools } from '../../../server/src/tools/browser.ts'
import type { Tool } from '../../../server/src/tools/types.ts'

/*
 * A page with one field (or one button), for the server's real browser tools to drive the desktop's real AgentBrowser
 * and its real page code (typePrep, typedCheck, setValue, clickProbe) on it, as in the app: only Chromium is
 * stood in for, by an element that edits its text the way a one-line field does.
 */

/** A text input as Chromium edits it: what is typed replaces the selection; setting `value` puts the caret at the end. */
export class Field {
  tagName = 'INPUT'
  type = 'text'
  disabled = false
  readOnly = false
  isContentEditable = false
  selectionStart = 0
  selectionEnd = 0
  attributes: Record<string, string> = {}
  private text = ''
  private root: { activeElement: unknown } = { activeElement: null }
  /** Every value the field held, in order. */
  held: string[] = []
  /** What the page does with what it holds after each change (a field that reads an amount its own way). */
  format: (value: string) => string = (v) => v
  get value() {
    return this.text
  }
  set value(v: string) {
    this.keep(String(v))
    this.selectionStart = this.selectionEnd = this.text.length
  }
  private keep(v: string) {
    this.text = this.format(v)
    this.held.push(this.text)
  }
  getAttribute(name: string) {
    return name === 'type' ? this.type : (this.attributes[name] ?? null)
  }
  hasAttribute(name: string) {
    return name in this.attributes
  }
  matches(selector: string) {
    return selector === ':disabled' && this.disabled
  }
  scrollIntoView() {}
  getBoundingClientRect() {
    return { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 }
  }
  getClientRects() {
    return [this.getBoundingClientRect()]
  }
  focus() {
    if (!this.disabled) this.root.activeElement = this
  }
  select() {
    this.setSelectionRange(0, this.text.length)
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
  }
  getRootNode() {
    return this.root
  }
  contains(x: unknown) {
    return x === this
  }
  dispatchEvent() {
    return true
  }
  /** A typed character (a `char` event) or an inserted text, in place of the selection: a read-only field keeps its text. */
  insert(s: string) {
    if (this.readOnly || this.disabled) return
    const at = this.selectionStart
    this.keep(this.text.slice(0, at) + s + this.text.slice(this.selectionEnd))
    this.selectionStart = this.selectionEnd = Math.min(at + s.length, this.text.length)
  }
  /** A key down that edits or moves (no modifiers): what a one-line field does with it. */
  press(key: string) {
    const [s, e] = [this.selectionStart, this.selectionEnd]
    const caret = (at: number) => this.setSelectionRange(at, at)
    if (key === 'Home') caret(0)
    else if (key === 'End') caret(this.text.length)
    else if (key === 'ArrowLeft') caret(s !== e ? s : Math.max(0, s - 1))
    else if (key === 'ArrowRight') caret(s !== e ? e : Math.min(this.text.length, e + 1))
    else if ((key === 'Backspace' || key === 'Delete') && !this.readOnly && !this.disabled) {
      const [from, to] = s !== e ? [s, e] : key === 'Backspace' ? [Math.max(0, s - 1), s] : [s, Math.min(this.text.length, s + 1)]
      this.keep(this.text.slice(0, from) + this.text.slice(to))
      caret(from)
    }
  }
}

/** A button: what clickProbe looks at on one. */
export class Button extends Field {
  tagName = 'BUTTON'
  type = 'submit'
}

// What the real page functions reach for in a page, and Node does not have.
const g = globalThis as any
g.HTMLInputElement ??= class {}
g.HTMLTextAreaElement ??= class {}
g.InputEvent ??= class extends Event {}
g.document ??= { hasFocus: () => false }
g.innerWidth ??= 1280
g.innerHeight ??= 900

const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>
let n = 0

/**
 * A conversation whose window is the desktop's real AgentBrowser on `url`, with `element` as its one field or button
 * ([e1]). `framed`: the field is in a frame without the page's focus, where the desktop writes the text with setValue
 * instead of typing it. Every press the desktop sends is in `pressed`.
 */
export async function oneElementPage(url: string, element: Field = new Field(), { framed = false } = {}) {
  const L = { ...(pageLib() as any), findRef: () => element, deepHit: () => element, reaches: () => true, describeShort: () => `${element.tagName === 'BUTTON' ? 'button' : 'textbox'} «Importe»` }
  const { context, Socket } = loadAgentBrowser({ typePrep, setValue, typedCheck, multiline, clickProbe })
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  const conversationId = `cnv_un_campo_${++n}`
  const s = browser.session(conversationId, 'synthetic')
  s.control = 'agent'
  const wc = s.win.webContents
  const go = (to: string) => void (wc.url = wc.mainFrame.url = to)
  go(url)
  wc.sendInputEvent = (e: { type: string; keyCode: string }) => (e.type === 'char' ? e.keyCode !== '\r' && element.insert(e.keyCode) : e.type === 'keyDown' && element.press(e.keyCode))
  wc.insertText = async (text: string) => element.insert(text)
  const frame = framed ? { url, origin: new URL(url).origin } : wc.mainFrame
  const pressed: unknown[] = []
  browser.target = () => ({ frame, ref: 'e1' })
  browser.assertDocument = () => {}
  browser.pointCursor = async () => {}
  browser.settle = async () => {}
  browser.scrollStill = async () => {}
  browser.requireConnectionControl = async () => {}
  browser.press = async (_wc: unknown, point: unknown) => void pressed.push(point)
  browser.pressSeen = async () => true
  browser.here = () => ({ url: wc.url, title: 'Página' })
  browser.exec = async (_frame: unknown, script: { fn: unknown; args: any }) => {
    if (typeof script.fn === 'function') return script.fn(L, script.args)
    if (script.fn === 'connectionProbe') return { tag: 'input', type: 'text', role: 'textbox', label: 'Importe', sensitive: false, code: false }
    return null
  }
  /** One operation of the server, answered by the desktop over its socket. */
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
      const button = element.tagName === 'BUTTON'
      if (op === 'describe' || op === 'focused') return { ref: p.ref ?? 'e1', role: button ? 'button' : 'textbox', tag: button ? 'button' : 'input', type: element.type, label: 'Importe', submit: false, sensitive: false, url: wc.url }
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
  const type = (text: string, append = false) => run('browser_type', { ref: 'e1', text, ...(append ? { append: true } : {}), efecto: 'escribir', para_que: 'Escribir en el formulario' })
  const key = (k: string, repeat?: number) => run('browser_key', { key: k, ...(repeat ? { repeat } : {}), efecto: k.length === 1 ? 'escribir' : 'navegar', para_que: 'Escribir en el formulario' })
  const click = () => run('browser_click', { ref: 'e1', efecto: 'navegar', para_que: 'Pulsar el botón' })
  return { element, conversationId, go, pressed, desktop, run, type, key, click }
}
