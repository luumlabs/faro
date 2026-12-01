/*
 * A small document for running a real component in node with react-dom's client (critica.md §10: the kit's test
 * harness), for what a static render cannot show: effects, state that changes, focus, and events going through
 * React's own listeners. It does only what React and the kit ask of a page: elements and text, attributes and
 * style, listeners in the three phases (capture, target, bubble) with `passive`, `preventDefault` and
 * `stopPropagation`, focus as a browser keeps it (taking a focused element out of the page leaves focus on <body>,
 * without an event), and what a layer over the page asks (`children`, `document.querySelectorAll`). Nothing is laid
 * out: a box measures what the test says it does. No dependency is added.
 *
 * Install it before react-dom/client is first imported (react-dom decides at import whether there is a page), and
 * after the component's own modules (so the interface's language stays the one of node, Spanish).
 */

const HTML = 'http://www.w3.org/1999/xhtml'

type Fn = ((e: FakeEvent) => void) | { handleEvent(e: FakeEvent): void }
interface Listener {
  fn: Fn
  capture: boolean
  passive: boolean
  once: boolean
}

/** What a test may set on an event: the fields React and the kit read. */
export interface EventInit {
  bubbles?: boolean
  cancelable?: boolean
  timeStamp?: number
  key?: string
  shiftKey?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  detail?: number
  button?: number
  buttons?: number
  clientX?: number
  clientY?: number
  pointerId?: number
  pointerType?: string
  isPrimary?: boolean
  deltaX?: number
  deltaY?: number
  relatedTarget?: FakeNode | null
}

export class FakeEvent {
  readonly type: string
  bubbles = false
  cancelable = true
  defaultPrevented = false
  timeStamp = performance.now()
  target: FakeTarget | null = null
  currentTarget: FakeTarget | null = null
  eventPhase = 0
  isTrusted = true
  key?: string
  shiftKey = false
  metaKey = false
  ctrlKey = false
  altKey = false
  detail = 0
  button = 0
  buttons = 0
  clientX = 0
  clientY = 0
  pointerId = 1
  pointerType = 'mouse'
  isPrimary = true
  deltaX = 0
  deltaY = 0
  relatedTarget: FakeNode | null = null
  /** Set while a passive listener runs: its preventDefault does nothing, as in a browser. */
  passiveNow = false
  stopped = false
  stoppedNow = false
  constructor(type: string, init: EventInit = {}) {
    this.type = type
    Object.assign(this, init)
  }
  preventDefault() {
    if (this.cancelable && !this.passiveNow) this.defaultPrevented = true
  }
  stopPropagation() {
    this.stopped = true
  }
  stopImmediatePropagation() {
    this.stopped = this.stoppedNow = true
  }
  getModifierState(key: string) {
    return (key === 'Shift' && this.shiftKey) || (key === 'Meta' && this.metaKey) || (key === 'Control' && this.ctrlKey) || (key === 'Alt' && this.altKey)
  }
}

export class FakeTarget {
  readonly listeners = new Map<string, Listener[]>()
  addEventListener(type: string, fn: Fn | null, o?: boolean | { capture?: boolean; passive?: boolean; once?: boolean }) {
    if (!fn) return
    const capture = typeof o === 'boolean' ? o : !!o?.capture
    const list = this.listeners.get(type) ?? []
    if (list.some((l) => l.fn === fn && l.capture === capture)) return
    list.push({ fn, capture, passive: typeof o === 'object' && !!o.passive, once: typeof o === 'object' && !!o.once })
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: Fn | null, o?: boolean | { capture?: boolean }) {
    const capture = typeof o === 'boolean' ? o : !!o?.capture
    const list = this.listeners.get(type)
    if (list) this.listeners.set(type, list.filter((l) => !(l.fn === fn && l.capture === capture)))
  }
  /** The listeners of one type here, as a test reads them. */
  listening(type: string): readonly { capture: boolean; passive: boolean }[] {
    return (this.listeners.get(type) ?? []).map(({ capture, passive }) => ({ capture, passive }))
  }
  /** Where an event goes after this one on its way up. */
  get up(): FakeTarget | null {
    return null
  }
  dispatchEvent(e: FakeEvent): boolean {
    const path: FakeTarget[] = []
    for (let t: FakeTarget | null = this; t; t = t.up) path.push(t)
    e.target = this
    let thrown: unknown
    const run = (t: FakeTarget, phase: 1 | 2 | 3, capture: boolean) => {
      e.currentTarget = t
      e.eventPhase = phase
      for (const l of [...(t.listeners.get(e.type) ?? [])]) {
        if (l.capture !== capture) continue
        if (l.once) t.removeEventListener(e.type, l.fn, l.capture)
        e.passiveNow = l.passive
        try {
          if (typeof l.fn === 'function') l.fn.call(t, e)
          else l.fn.handleEvent(e)
        } catch (err) {
          thrown ??= err
        }
        e.passiveNow = false
        if (e.stoppedNow) return
      }
    }
    for (let i = path.length - 1; i > 0 && !e.stopped; i--) run(path[i]!, 1, true)
    if (!e.stopped) run(this, 2, true)
    if (!e.stopped) run(this, 2, false)
    if (e.bubbles) for (let i = 1; i < path.length && !e.stopped; i++) run(path[i]!, 3, false)
    e.currentTarget = null
    e.eventPhase = 0
    if (thrown) throw thrown
    return !e.defaultPrevented
  }
}

export class FakeNode extends FakeTarget {
  parentNode: FakeNode | null = null
  readonly childNodes: FakeNode[] = []
  ownerDocument: FakeDocument
  readonly nodeType: number
  readonly nodeName: string
  constructor(ownerDocument: FakeDocument, nodeType: number, nodeName: string) {
    super()
    this.ownerDocument = ownerDocument
    this.nodeType = nodeType
    this.nodeName = nodeName
  }
  override get up(): FakeTarget | null {
    return this.parentNode
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes
    return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null
  }
  get previousSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes
    return siblings ? (siblings[siblings.indexOf(this) - 1] ?? null) : null
  }
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null
  }
  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null)
  }
  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    child.parentNode?.removeChild(child)
    const at = before ? this.childNodes.indexOf(before) : -1
    if (before && at < 0) throw new Error('insertBefore: not a child of this node')
    if (at < 0) this.childNodes.push(child)
    else this.childNodes.splice(at, 0, child)
    child.parentNode = this
    return child
  }
  removeChild<T extends FakeNode>(child: T): T {
    const at = this.childNodes.indexOf(child)
    if (at < 0) throw new Error('removeChild: not a child of this node')
    this.childNodes.splice(at, 1)
    child.parentNode = null
    this.ownerDocument.letGoInside(child)
    return child
  }
  contains(node: FakeNode | null): boolean {
    for (let n = node; n; n = n.parentNode) if (n === this) return true
    return false
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    for (const c of [...this.childNodes]) this.removeChild(c)
    if (v) this.appendChild(this.ownerDocument.createTextNode(String(v)))
  }
  getRootNode(): FakeNode {
    let n: FakeNode = this
    while (n.parentNode) n = n.parentNode
    return n
  }
}

export class FakeText extends FakeNode {
  data: string
  constructor(doc: FakeDocument, data: string) {
    super(doc, 3, '#text')
    this.data = data
  }
  get nodeValue() {
    return this.data
  }
  set nodeValue(v: string) {
    this.data = String(v)
  }
  override get textContent() {
    return this.data
  }
  override set textContent(v: string) {
    this.data = String(v)
  }
}

type Style = Record<string, string> & { setProperty(k: string, v: string): void; removeProperty(k: string): string; getPropertyValue(k: string): string }
function style(): Style {
  const s = {} as Style
  Object.defineProperties(s, {
    setProperty: { value: (k: string, v: string) => void (s[k] = String(v)) },
    removeProperty: { value: (k: string) => ((v) => (delete s[k], v ?? ''))(s[k]) },
    getPropertyValue: { value: (k: string) => s[k] ?? '' },
  })
  return s
}

export class FakeElement extends FakeNode {
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly style = style()
  onclick: unknown = null
  offsetWidth = 0
  offsetHeight = 0
  scrollLeft = 0
  scrollTop = 0
  /** Where it is on the screen: what getBoundingClientRect says (nothing is laid out). */
  box = { left: 0, top: 0, width: 0, height: 0 }
  readonly namespaceURI: string
  constructor(doc: FakeDocument, namespaceURI: string, name: string) {
    super(doc, 1, namespaceURI === HTML ? name.toUpperCase() : name)
    this.namespaceURI = namespaceURI
    this.tagName = this.nodeName
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name.toLowerCase() === name || this.namespaceURI !== HTML ? name : name.toLowerCase(), String(value))
  }
  setAttributeNS(_ns: string | null, name: string, value: unknown) {
    this.setAttribute(name, value)
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  hasAttribute(name: string) {
    return this.attributes.has(name)
  }
  removeAttribute(name: string) {
    this.attributes.delete(name)
  }
  removeAttributeNS(_ns: string | null, name: string) {
    this.attributes.delete(name.replace(/^.*:/, ''))
    this.attributes.delete(name)
  }
  get className() {
    return this.getAttribute('class') ?? ''
  }
  get id() {
    return this.getAttribute('id') ?? ''
  }
  focus() {
    this.ownerDocument.focusOn(this)
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.focusOn(null)
  }
  /**
   * `:focus-visible` is what the test says the last focus came by (the keys, or not); otherwise simple selectors,
   * one inside another (`.ex-tools button`), and lists of them.
   */
  matches(selector: string): boolean {
    if (selector === ':focus-visible') return this.ownerDocument.byKeys && this.ownerDocument.activeElement === this
    return selector.split(',').some((one) => {
      const chain = one.trim().split(/\s+/)
      if (!simple(this, chain.pop()!)) return false
      let from: FakeNode | null = this.parentNode
      for (const part of chain.reverse()) {
        while (from && !(from instanceof FakeElement && simple(from, part))) from = from.parentNode
        if (!from) return false
        from = from.parentNode
      }
      return true
    })
  }
  closest(selector: string): FakeElement | null {
    for (let n: FakeNode | null = this; n; n = n.parentNode) if (n instanceof FakeElement && n.matches(selector)) return n
    return null
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = []
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (c.matches(selector)) out.push(c)
          walk(c)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  /** Its child elements, without the text (what a layer walks to make the rest of the page inert). */
  get children(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement)
  }
  getBoundingClientRect() {
    const { left, top, width, height } = this.box
    return { left, top, width, height, x: left, y: top, right: left + width, bottom: top + height }
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() {
    return false
  }
}

/** One simple selector: `tag`, `.class`, `[attr]`, `[attr="value"]`, or several together (`button.ex-btn[title]`). */
function simple(el: FakeElement, selector: string): boolean {
  const parts = selector.match(/^[a-zA-Z][\w-]*|\.[\w-]+|\[[^\]]+\]/g)
  if (!parts || parts.join('') !== selector) return false
  return parts.every((p) => {
    if (p.startsWith('.')) return el.className.split(/\s+/).includes(p.slice(1))
    if (p.startsWith('[')) {
      const [, name, value] = p.match(/^\[([^=\]]+)(?:="?([^"\]]*)"?)?\]$/) ?? []
      return !!name && el.hasAttribute(name) && (value === undefined || el.getAttribute(name) === value)
    }
    return el.tagName.toLowerCase() === p.toLowerCase()
  })
}

export class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement
  readonly head: FakeElement
  readonly body: FakeElement
  defaultView: FakeWindow | null = null
  /** Whether the last focus came by the keys (what `:focus-visible` answers). */
  byKeys = false
  private active: FakeElement | null = null
  constructor() {
    super(undefined as unknown as FakeDocument, 9, '#document')
    this.ownerDocument = this
    this.documentElement = this.appendChild(this.createElement('html'))
    this.head = this.documentElement.appendChild(this.createElement('head'))
    this.body = this.documentElement.appendChild(this.createElement('body'))
  }
  override get up(): FakeTarget | null {
    return this.defaultView
  }
  get activeElement(): FakeElement {
    return this.active ?? this.body
  }
  createElement(name: string) {
    return new FakeElement(this, HTML, name)
  }
  createElementNS(ns: string, name: string) {
    return new FakeElement(this, ns, name)
  }
  createTextNode(text: string) {
    return new FakeText(this, String(text))
  }
  getElementById(id: string) {
    return this.documentElement.querySelectorAll(`[id="${id}"]`)[0] ?? null
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector)
  }
  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector)
  }
  /** Focus moves: blur and focusout where it was, focus and focusin where it goes (focusout and focusin bubble). */
  focusOn(el: FakeElement | null) {
    const before = this.active
    if (before === el) return
    this.active = el
    if (before) {
      before.dispatchEvent(new FakeEvent('blur', { bubbles: false, cancelable: false, relatedTarget: el }))
      before.dispatchEvent(new FakeEvent('focusout', { bubbles: true, cancelable: false, relatedTarget: el }))
    }
    if (el) {
      el.dispatchEvent(new FakeEvent('focus', { bubbles: false, cancelable: false, relatedTarget: before }))
      el.dispatchEvent(new FakeEvent('focusin', { bubbles: true, cancelable: false, relatedTarget: before }))
    }
  }
  /** A node taken out of the page: if focus was in it, it falls to <body>, silently, as in a browser. */
  letGoInside(node: FakeNode) {
    if (this.active && node.contains(this.active)) this.active = null
  }
}

export class FakeWindow extends FakeTarget {
  readonly window = this
  readonly HTMLIFrameElement = class {}
  event: FakeEvent | undefined = undefined
  readonly document: FakeDocument
  constructor(document: FakeDocument) {
    super()
    this.document = document
    document.defaultView = this
  }
}

/** A page in this process: `window` and `document` are this fake's until `remove()`. */
export function installDom(): { window: FakeWindow; document: FakeDocument; remove(): void } {
  const document = new FakeDocument()
  const window = new FakeWindow(document)
  const g = globalThis as Record<string, unknown>
  const names = ['window', 'document', 'Node', 'Element', 'HTMLElement'] as const
  const before = Object.fromEntries(names.map((n) => [n, g[n]]))
  Object.assign(g, { window, document, Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement })
  return {
    window,
    document,
    remove() {
      Object.assign(g, before)
    },
  }
}

/**
 * Some time for React: its scheduler, its microtasks and the effects they set off. The wait alone is not enough on a
 * busy machine: the process can be held past it, and then what was due before (a frame, a render React had scheduled
 * for the end of the turn) is due at the same moment. Node runs its timers first, so the test went on before the page
 * was drawn. A few turns of the loop after the wait let all of that run, in the order it would have.
 */
export const settle = async (ms = 25) => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms))
  for (let turn = 0; turn < 4; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
}
