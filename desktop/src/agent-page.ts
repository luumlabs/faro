/*
 * What the agents' browser runs inside a page, and the pure helpers around it (agent-browser.ts sends these; the
 * desktop's unit tests check them without Electron, and desktop/test/browser drives them in a real Chromium).
 *
 * Every page function here is serialized with toString() and run in the page, so it may use only its arguments and
 * the page's own globals: never an import or anything else from this module. `pageLib()` builds the helpers each
 * script receives as `L`.
 *
 * What makes agent browsing fail in practice, and what this does about it (as Playwright's ref model, browser-use
 * and the computer-use agents do):
 *  - a ref goes stale when a framework re-renders the same element: each ref keeps a fingerprint (role, name, a few
 *    attributes and the row it sits in), and a ref whose element vanished is found again only when exactly one
 *    element has that fingerprint (a list of identical «Archivar» buttons is never guessed);
 *  - web components hide their controls in shadow roots: the outline, the lookups and the hit test go through open
 *    shadow roots;
 *  - long pages: every element is read, and the ones nearest the visible part go first, with a note of how many
 *    more are above or below (scrolling then brings them in); long text is the part around the view;
 *  - a click that lands on a cookie banner or a sticky bar instead: the hit test says what covers the element, and
 *    a click is never sent through it; when only the middle of the element is covered (a badge, a bubble) another
 *    point of it is pressed, and what a web component draws in its button's slot is that button, not a cover;
 *  - a point of an old screenshot: a picture is tied to the document, the address and the scroll position it was
 *    taken at (`Pictured`), and each scroller keeps where it was when (`scrolls`), so pixels of another page or of
 *    the page before it scrolled are refused instead of pressed;
 *  - pages that scroll only an inner panel (mail, chat apps): scrolling finds that panel;
 *  - fields mistaken for secrets: generated ids («kOtpQe», «ucc-2») are not read as words;
 *  - controls without semantics (docs/auditoria-ui/05 A4): a checkbox, radio or file input drawn hidden behind its
 *    label is read as that label, with the input's role and state; calendar days, selectable rows and `data-date`
 *    cells are elements; whatever the page draws with a pointer cursor (React cards and rows, which leave no onclick)
 *    is a `generic-clickable`, up to POINTER_MAX; an icon-only button gets its SVG title or, failing that, a hint
 *    from its test id, icon name or class.
 */

/** The helpers every page script gets as `L`. Runs in the page. */
export function pageLib() {
  const ACT =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton],[role=treeitem],[role=gridcell],[role=row][aria-selected],[data-date],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])'
  const CONTAINER = 'nav,main,form,dialog,aside,[role=dialog],[role=alertdialog],[role=navigation],[role=main],[role=search],[role=form],[role=menu],[role=listbox],[role=tablist],[role=grid],table'
  const STRUCT = CONTAINER + ',h1,h2,h3,h4,h5,h6,[role=heading],[role=alert],iframe'
  /** The small containers an element's fingerprint takes its context from (a mail row, a list item). */
  const ROW = 'li,tr,[role=row],[role=listitem],[role=option],article,[role=article]'

  // ── Secrets: fields the agent never types into ──
  const SENS_AC = /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/i
  /** What names a password, a one-time code and nothing else, and a card or an account (a PIN may be any of the three). */
  const PASS_WORDS = new Set(['password', 'passwd', 'passwort', 'pwd', 'pass', 'passcode', 'passphrase', 'contrasena', 'contraseña', 'senha', 'clave'])
  const CODE_WORDS = new Set(['otp', 'totp', '2fa', 'mfa'])
  const CARD_WORDS = new Set(['cvc', 'cvv', 'cvv2', 'cvn', 'csc', 'iban', 'ssn', 'pan', 'ccnum', 'cardnum', 'cardnumber', 'ccnumber', 'creditcard', 'tarjeta'])
  const SENS_WORDS = new Set([...PASS_WORDS, 'pin', 'nip', ...CODE_WORDS, ...CARD_WORDS])
  const CODE_PHRASES = [/\bone ?time\b/, /\bsecurity code\b/, /\bverification code\b/, /\bauth(entication)? code\b/, /c[oó]digo de (seguridad|verificaci[oó]n)/]
  const CARD_PHRASES = [/\bcard (number|num|no)\b/, /\b(credit|debit) card\b/, /\bcc (number|num|csc|cvc|cvv|exp)\b/, /\baccount (number|num|no)\b/, /\brouting\b/, /\bsort code\b/, /n[uú]mero de (la )?tarjeta/]
  const SENS_PHRASES = [...CODE_PHRASES, ...CARD_PHRASES]
  const camel = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  const words = (s: string) => camel(s).toLowerCase().split(/[^a-z0-9ñáéíóúü]+/).filter(Boolean)
  /** An id or name a framework made up («kOtpQe»): its letters are not words. */
  const generated = (s: string) => !/[-_.:\s]/.test(s) && s.length <= 10 && /[A-Z]/.test(s.slice(1)) && camel(s).split(' ').some((p) => p.length <= 2 && !/^(cc|id|no|nr)$/i.test(p))
  /** A password, a one-time code or a card field, by its autocomplete, name, id or placeholder. */
  const sensitiveText = (autocomplete: string, name: string, id: string, placeholder: string) => {
    if (SENS_AC.test(String(autocomplete || ''))) return true
    const parts: [string, boolean][] = [
      [String(name || ''), true],
      [String(id || ''), true],
      [String(placeholder || ''), false],
    ]
    for (const [s, code] of parts) {
      if (!s || (code && generated(s))) continue
      const w = words(s).join(' ').replace(/\bpalabras? clave\b/g, ' ')
      if (w.split(' ').some((x) => SENS_WORDS.has(x)) || SENS_PHRASES.some((r) => r.test(w))) return true
    }
    return false
  }
  const PASS_AC = /(^|\s)(current-password|new-password)(\s|$)/i
  const isPasswordField = (el: Element) => {
    if (el.tagName !== 'INPUT') return false
    const i = el as HTMLInputElement
    const rawType = (i.getAttribute('type') || i.type || '').toLowerCase()
    if (i.type === 'password' || rawType === 'password') return true
    return (!rawType || rawType === 'text') && PASS_AC.test(i.getAttribute('autocomplete') || '')
  }
  const isSecret = (el: Element) => {
    if (el.hasAttribute('data-faro-secret')) return true
    if (el.tagName !== 'INPUT') return false
    const i = el as HTMLInputElement
    return isPasswordField(i) || sensitiveText(i.getAttribute('autocomplete') || '', i.name || '', i.id || '', i.getAttribute('placeholder') || '') || codeBoxes(i).length > 0
  }

  // ── One-time codes: the secret fields a code sent to her may go into ──
  const CODE_AC = /(^|\s)one-time-code(\s|$)/i
  /** Words that say «code»: a one-time code's, where nothing says password or card. */
  const CODE_SAID = /\b(codes?|c[oó]digos?|verification|verificaci[oó]n|one ?time|sms)\b/
  /** What a field's names say, as words (a generated id or name says nothing). */
  const saidBy = (parts: [string, boolean][]) => parts.filter(([s, code]) => s && !(code && generated(s))).map(([s]) => words(s).join(' ')).join(' ')
  const saysCard = (said: string) => said.split(' ').some((w) => CARD_WORDS.has(w)) || CARD_PHRASES.some((r) => r.test(said))
  /**
   * A one-time code's field (not a password's, nor a card's number or code), by its autocomplete, name, id, placeholder
   * and label. `cardNear`: its form has a card's field, where a «security code» is the card's. `fewDigits`: it takes
   * four to eight digits and no more, which is a code where nothing says otherwise.
   */
  const codeText = (autocomplete: string, name: string, id: string, placeholder: string, label: string, cardNear: boolean, fewDigits: boolean) => {
    if (CODE_AC.test(String(autocomplete || ''))) return true
    if (SENS_AC.test(String(autocomplete || ''))) return false
    const said = saidBy([[String(name || ''), true], [String(id || ''), true], [String(placeholder || ''), false], [String(label || ''), false]])
    if (saysCard(said) || said.split(' ').some((w) => PASS_WORDS.has(w))) return false
    if (said.split(' ').some((w) => CODE_WORDS.has(w))) return true
    return !cardNear && (fewDigits || CODE_SAID.test(said))
  }
  /** One-character boxes that are something else's: a date, the last digits of a card. */
  const OTHER_BOXES = /\b(dd|mm|yy|yyyy|day|month|year|date|dob|birth|fecha|dia|día|mes|año|nacimiento|card|zip|postal)\b/
  /** A field that says it takes digits. */
  const numeric = (x: HTMLInputElement) => /^(numeric|decimal)$/i.test(x.getAttribute('inputmode') || '') || /^(tel|number)$/i.test(x.getAttribute('type') || '') || /\\d|0-9/.test(x.getAttribute('pattern') || '')
  const isBox = (x: Element) => x.tagName === 'INPUT' && (x as HTMLInputElement).maxLength === 1 && /^(text|tel|number)?$/i.test(x.getAttribute('type') || '')
  /**
   * The boxes of a one-time code written a character to a box, in page order, when `el` is one of them: four to eight
   * visible one-character inputs together, of digits or named as a code. Empty when it is not.
   */
  const codeBoxes = (el: Element): HTMLInputElement[] => {
    if (!isBox(el)) return []
    let boxes: HTMLInputElement[] = []
    for (let up = parentOf(el), n = 0; up && n < 4 && boxes.length < 4; up = parentOf(up), n++) {
      const all = [...up.querySelectorAll('input')].filter(isBox)
      // A grid of them (a crossword, a sudoku) is no code, and is not measured box by box.
      if (all.length > 32) return []
      boxes = all.filter(isVisible)
    }
    if (boxes.length < 4 || boxes.length > 8 || !boxes.includes(el as HTMLInputElement)) return []
    const said = boxes.map((x) => saidBy([[x.name || '', true], [x.id || '', true], [x.getAttribute('placeholder') || '', false], [x.getAttribute('aria-label') || '', false]])).join(' ')
    if (saysCard(said) || OTHER_BOXES.test(said) || said.split(' ').some((w) => PASS_WORDS.has(w))) return []
    return boxes.some((x) => numeric(x) || CODE_AC.test(x.getAttribute('autocomplete') || '')) || CODE_SAID.test(said) || said.split(' ').some((w) => CODE_WORDS.has(w)) ? boxes : []
  }
  /** The form a field is in (the page, without one) has a card's field. */
  const cardNear = (el: HTMLInputElement) =>
    [...(el.form ?? document).querySelectorAll('input')].slice(0, 200).some((i) => i !== el && (/(^|\s)cc-/i.test(i.getAttribute('autocomplete') || '') || saysCard(saidBy([[i.name || '', true], [i.id || '', true], [i.getAttribute('placeholder') || '', false]]))))
  /** A secret field that takes a one-time code: a password field only when its autocomplete says so. */
  const isCode = (el: Element) => {
    if (el.tagName !== 'INPUT') return false
    const i = el as HTMLInputElement
    const [ac, placeholder] = [i.getAttribute('autocomplete') || '', i.getAttribute('placeholder') || '']
    if (i.type === 'password') return CODE_AC.test(ac)
    return codeBoxes(i).length > 0 || (sensitiveText(ac, i.name || '', i.id || '', placeholder) && codeText(ac, i.name || '', i.id || '', placeholder, labelOf(i), cardNear(i), numeric(i) && i.maxLength >= 4 && i.maxLength <= 8))
  }
  /** What a search box says of itself, and a code that is something else's (a postcode, a discount). */
  const NOT_A_CODE = /\b(search|buscar?|b[uú]squeda|query|find|postal|zip|promo\w*|descuento|discount|cup[oó]n|coupon|voucher)\b/
  /**
   * A one-line input the page calls a code's, secret or not (`<input name="code">`), by its autocomplete, name, id,
   * placeholder and label: the only kind of ordinary field a code sent to her is written into (the server:
   * tools/browser.ts secretSource). Never a text area, a rich text field or a search box, whatever they are called:
   * the box a message is written in is how a code is handed to whoever asks for it there.
   */
  const codeNamed = (el: Element) => {
    if (el.tagName !== 'INPUT' || !/^(text|tel|number)?$/i.test(el.getAttribute('type') || '')) return false
    const i = el as HTMLInputElement
    if (/^(searchbox|combobox)$/i.test(i.getAttribute('role') || '') || i.closest('[role=search]')) return false
    const [ac, placeholder, label] = [i.getAttribute('autocomplete') || '', i.getAttribute('placeholder') || '', labelOf(i)]
    if (NOT_A_CODE.test(saidBy([[i.name || '', true], [i.id || '', true], [placeholder, false], [label, false]]))) return false
    return codeText(ac, i.name || '', i.id || '', placeholder, label, cardNear(i), false)
  }

  // ── Visibility, names and roles ──
  const isVisible = (el: Element) => {
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) return false
    const s = getComputedStyle(el)
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05
  }
  const norm = (t: unknown) => String(t ?? '').replace(/\s+/g, ' ').trim()
  const isField = (el: Element) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
  const rootOf = (el: Element) => el.getRootNode() as Document | ShadowRoot
  const byIds = (el: Element, ids: string) =>
    ids
      .split(/\s+/)
      .map((i) => (rootOf(el).getElementById?.(i) as HTMLElement | null)?.innerText || '')
      .join(' ')
      .trim()
  /** An SVG's own title (an icon that names itself). */
  const svgTitle = (el: Element) => norm((el.tagName.toLowerCase() === 'svg' ? el : el.querySelector?.('svg'))?.querySelector?.('title')?.textContent)
  /** What is drawn in an element's slots: a web component's button is named by the component's own text, which is not inside it in the DOM. */
  const slotted = (el: Element) =>
    [...(el.querySelectorAll?.('slot') ?? [])]
      .flatMap((s) => (s as HTMLSlotElement).assignedNodes({ flatten: true }))
      .map((n) => n.textContent || '')
      .join(' ')
      .trim()
  const labelOf = (el: Element): string => {
    const h = el as HTMLElement
    const aria = el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') && byIds(el, el.getAttribute('aria-labelledby')!))
    if (aria) return aria
    if (el.id) {
      try {
        const l = rootOf(el).querySelector('label[for="' + CSS.escape(el.id) + '"]') as HTMLElement | null
        if (l && l.innerText) return l.innerText
      } catch {}
    }
    const wrap = el.closest('label') as HTMLElement | null
    if (wrap && wrap.innerText) return wrap.innerText
    if (isField(el)) return el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || ''
    if (el.tagName === 'IFRAME') return el.getAttribute('title') || el.getAttribute('name') || ''
    const buttonValue = el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes((el as HTMLInputElement).type) ? (el as HTMLInputElement).value : ''
    return (
      h.innerText ||
      slotted(el) ||
      buttonValue ||
      el.getAttribute('title') ||
      (el.querySelector?.('img') as HTMLImageElement | null)?.alt ||
      el.getAttribute('alt') ||
      svgTitle(el) ||
      (el.getAttribute('aria-describedby') ? byIds(el, el.getAttribute('aria-describedby')!) : '') ||
      ''
    )
  }

  // ── Controls without semantics ──
  /** Words a class, a test id or an icon name gives («icon-close» → «close», «cartButton» → «cart»). */
  const NOISE = new Set(['icon', 'icons', 'ico', 'ic', 'btn', 'button', 'svg', 'fa', 'fas', 'far', 'fab', 'mdi', 'material', 'symbols', 'outlined', 'rounded', 'sharp', 'glyph', 'sm', 'md', 'lg', 'xl', 'small', 'large', 'primary', 'secondary', 'ghost', 'link', 'active', 'hover', 'focus', 'disabled', 'wrapper', 'container', 'inner', 'root', 'item', 'el', 'js', 'is', 'has', 'the', 'w', 'h', 'flex', 'block', 'inline', 'hidden', 'relative', 'absolute', 'cursor', 'pointer'])
  const hintWords = (raw: string): string => {
    const out: string[] = []
    for (const token of String(raw || '').split(/\s+/)) {
      // Hashed classes of CSS-in-JS («css-1x2y3z», «sc-AxjAm», «_a1b2c3») say nothing.
      if (!token || /^(css|sc|jsx|emotion|styled)-|^_|\d{3,}|[a-z]+\d+[a-z]+\d/i.test(token)) continue
      for (const w of camel(token).toLowerCase().split(/[^a-z]+/)) if (w.length >= 3 && !NOISE.has(w) && !out.includes(w)) out.push(w)
      if (out.length >= 3) break
    }
    return out.slice(0, 3).join(' ')
  }
  /** For an element with no name: a hint from its test id, icon name or class (its own, then its icon's). */
  const iconHint = (el: Element): string => {
    const icon = el.querySelector?.('svg,i,[class*=icon],[data-icon]') ?? null
    const sources = [el.getAttribute('data-testid'), el.getAttribute('data-test'), el.getAttribute('data-icon'), icon?.getAttribute('data-icon'), el.getAttribute('class'), icon?.getAttribute('class'), el.getAttribute('name'), el.id && !generated(el.id) ? el.id : '']
    for (const src of sources) {
      const h = hintWords(String(src ?? ''))
      if (h) return h
    }
    return ''
  }
  /** A label that stands in for its hidden checkbox, radio or file input (drawn with a styled span instead). */
  const standIn = (el: Element): HTMLInputElement | null => {
    if (el.tagName !== 'LABEL') return null
    const control = (el as HTMLLabelElement).control as HTMLInputElement | null
    if (!control || control.tagName !== 'INPUT' || !['checkbox', 'radio', 'file'].includes((control.type || '').toLowerCase())) return null
    return !isVisible(control) && isVisible(el) && norm((el as HTMLElement).innerText) ? control : null
  }
  /**
   * What the page draws as clickable without saying so (a React card or row: cursor pointer, no role, no onclick):
   * the outermost element with the pointer, with some text or a title, not already an element nor holding one.
   */
  const pointerOnes = (skip: Set<Element>, limit: number): Element[] => {
    const out: Element[] = []
    const cands = deepAll('div,span,li,img,svg,p,td,th,section,article,figure,header,footer,h1,h2,h3,h4,h5,h6', 9000)
    const cursor = new Map<Element, boolean>()
    const pointer = (x: Element | null): boolean => {
      if (!x) return false
      let v = cursor.get(x)
      if (v === undefined) {
        v = getComputedStyle(x).cursor === 'pointer'
        cursor.set(x, v)
      }
      return v
    }
    for (const el of cands) {
      if (out.length >= limit) break
      if (skip.has(el) || el.matches(ACT) || el.closest(ACT)) continue
      const r = el.getBoundingClientRect()
      if (r.width < 8 || r.height < 8 || r.width * r.height > innerWidth * innerHeight * 0.6) continue
      if (!pointer(el) || pointer(parentOf(el))) continue
      if (!isVisible(el) || el.querySelector('a[href],button,input,select,textarea')) continue
      const text = norm((el as HTMLElement).innerText || el.getAttribute('title') || el.getAttribute('aria-label') || (el as HTMLImageElement).alt || '')
      if (!text || text.length > 300) continue
      out.push(el)
    }
    return out
  }
  const IMPLICIT: Record<string, string> = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button', NAV: 'navigation', MAIN: 'main', FORM: 'form', DIALOG: 'dialog', ASIDE: 'complementary', HEADER: 'banner', FOOTER: 'contentinfo', TABLE: 'table', IFRAME: 'iframe', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading' }
  const roleOf = (el: Element) => {
    const r = el.getAttribute('role')
    if (r) return r.split(' ')[0]!
    if (el.tagName === 'INPUT') {
      const t = ((el as HTMLInputElement).type || 'text').toLowerCase()
      return ({ checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button', image: 'button', range: 'slider', number: 'spinbutton', search: 'searchbox', file: 'file' } as Record<string, string>)[t] || 'textbox'
    }
    if ((el as HTMLElement).isContentEditable) return 'textbox'
    return IMPLICIT[el.tagName] || (el.hasAttribute('onclick') || el.hasAttribute('tabindex') ? 'generic-clickable' : el.tagName.toLowerCase())
  }
  /**
   * A field she typed in by hand (the live view marks it: desktop/src/remote-input.ts) whose words she has not given
   * yet: her «Listo, sigue» gives them (AgentBrowser.handBack marks them, giveTyped), and a field she types in again in
   * a later hold is hers again until she gives that one back.
   */
  const HERS = '[data-faro-person]:not([data-faro-given])'
  /**
   * An element's name where her own words could be in it: a rich text field of hers (HERS), or what holds one, is named
   * only by its own label or placeholder, as a reading names it (outline). A form field's name never carries its value anyway.
   */
  const nameOf = (el: Element): string => {
    if (isField(el) || !(el.closest(HERS) || el.querySelector?.(HERS))) return labelOf(el)
    return el.getAttribute('aria-label') || el.getAttribute('placeholder') || ''
  }
  /** An element's text with what she typed by hand in a rich text field of hers inside it (HERS) said as hers, never quoted (as a reading does). */
  const textOf = (el: HTMLElement): string => {
    let text = norm(el.innerText)
    for (const m of el.querySelectorAll?.(HERS) ?? []) {
      const typed = (m as HTMLElement).isContentEditable ? norm((m as HTMLElement).innerText) : ''
      if (typed.length > 1) text = text.split(typed).join('(lo escribió tu persona)')
    }
    return text
  }
  /** Role and short name. Never the words of a rich text field of hers (HERS), in it or around it. */
  const describeShort = (el: Element) => {
    const hers = !!el.closest(HERS) || !!el.querySelector?.(HERS)
    const name = hers ? '' : norm(labelOf(el)).slice(0, 50)
    return roleOf(el) + (name ? ' «' + name + '»' : '')
  }

  // ── Through shadow roots ──
  /** The element's parent, stepping out of a shadow root to its host. */
  const parentOf = (el: Element): Element | null => el.parentElement || ((el.getRootNode() as ShadowRoot).host ?? null)
  const composedContains = (outer: Element, inner: Element) => {
    for (let x: Element | null = inner; x; x = parentOf(x)) if (x === outer) return true
    return false
  }
  /** The element's parent as the page is drawn: the slot a child of a web component is shown in, else its parent, else its shadow root's host. */
  const flatParent = (el: Element): Element | null => el.assignedSlot || el.parentElement || ((el.getRootNode() as ShadowRoot).host ?? null)
  const flatContains = (outer: Element, inner: Element) => {
    for (let x: Element | null = inner; x; x = flatParent(x)) if (x === outer) return true
    return false
  }
  /**
   * A click that lands on `hit` is a click on `el`: `el` itself, something inside it (in its shadow tree, or a child
   * drawn in one of its slots: a web component's button whose label is its light-DOM text), what it is inside of, or
   * the label that stands for it.
   */
  const reaches = (el: Element, hit: Element | null) =>
    !!hit && (hit === el || composedContains(el, hit) || flatContains(el, hit) || composedContains(hit, el) || (hit.closest?.('label') as HTMLLabelElement | null)?.control === el)
  /** Every element matching `selector`, in page order, inside open shadow roots too. */
  const deepAll = (selector: string, limit = 5000): Element[] => {
    const out: Element[] = []
    const visit = (root: Document | ShadowRoot) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
      for (let n = walker.nextNode() as Element | null; n && out.length < limit; n = walker.nextNode() as Element | null) {
        if (n.matches(selector)) out.push(n)
        const shadow = (n as HTMLElement).shadowRoot
        if (shadow) visit(shadow)
      }
    }
    visit(document)
    return out
  }
  /** What a click at (x, y) really lands on, inside shadow roots too. */
  const deepHit = (x: number, y: number): Element | null => {
    let h = document.elementFromPoint(x, y)
    while (h && (h as HTMLElement).shadowRoot) {
      const inner = (h as HTMLElement).shadowRoot!.elementFromPoint(x, y)
      if (!inner || inner === h) break
      h = inner
    }
    return h
  }

  // ── What scrolled ──
  type Scrolls = { n: number; hist: WeakMap<Element, { n: number; x: number; y: number }[]>; known: Element[] }
  const scroller = () => (document.scrollingElement || document.documentElement) as Element
  /**
   * What has scrolled in this document since Faro first looked, as versions: `n` goes up each time a scroller (the
   * page itself, a list, a panel) is found somewhere else than last time, and each scroller keeps where it was from
   * which version on. A picture taken at version 7 can then be told from the page at version 9, and by how much each
   * part of it moved. One listener, installed once; nothing of the page is read but scroll positions.
   */
  const scrolls = (): Scrolls => {
    const w = window as any
    if (!w.__faroScroll) {
      w.__faroScroll = { n: 0, hist: new WeakMap(), known: [] } as Scrolls
      addEventListener('scroll', (e) => noteScroll(e.target === document || !(e.target instanceof Element) ? scroller() : e.target), { capture: true, passive: true })
      noteScroll(scroller(), true)
    }
    return w.__faroScroll as Scrolls
  }
  /** Where a scroller is now. `still`: seen before it moves (her wheel is about to reach it), so this is where it has been all along. */
  const noteScroll = (el: Element, still = false) => {
    const S = scrolls()
    const x = el.scrollLeft
    const y = el.scrollTop
    const h = S.hist.get(el)
    if (!h) {
      S.hist.set(el, [{ n: still ? 0 : ++S.n, x, y }])
      S.known.unshift(el)
      if (S.known.length > 24) S.known.pop()
      return
    }
    const last = h[h.length - 1]!
    if (last.x === x && last.y === y) return
    h.push({ n: ++S.n, x, y })
    // A few seconds of one long scroll (an entry a drawn frame): a picture older than that is not placed.
    if (h.length > 256) h.shift()
  }
  /** The version now, after looking again at every scroller known: a scroll is in the picture before its event is delivered. */
  const scrollVersion = () => {
    const S = scrolls()
    for (const el of [...S.known]) if (el.isConnected) noteScroll(el)
    return S.n
  }
  /** Where `el` was at version `n`: null when it has not moved since Faro looks, undefined when that is not known any more. */
  const scrolledAt = (el: Element, n: number): { x: number; y: number } | null | undefined => {
    const h = scrolls().hist.get(el)
    if (!h) return null
    for (let i = h.length - 1; i >= 0; i--) if (h[i]!.n <= n) return h[i]!
    return undefined
  }
  /** Whether what is drawn at `el` scrolled after version `n` (the page, or a scroller it is inside of). */
  const scrolledSince = (el: Element | null, n: number) => {
    const S = scrolls()
    scrollVersion()
    const moved = (x: Element) => (S.hist.get(x)?.at(-1)?.n ?? 0) > n
    for (let x = el; x; x = flatParent(x)) if (moved(x)) return true
    return moved(scroller())
  }

  // ── Refs that survive a re-render ──
  /** What an element is, independent of the DOM node: role, name, a few stable attributes and the row it is in. */
  const fpOf = (el: Element, rows?: Map<Element, string>) => {
    const row = parentOf(el)?.closest?.(ROW) as HTMLElement | null
    let context = ''
    if (row) {
      // Read once per row in a pass (a list of 500 rows is 500 reads, not one per element in each row).
      const known = rows?.get(row)
      context = known ?? norm((row.textContent || '').slice(0, 400)).slice(0, 60)
      if (known === undefined) rows?.set(row, context)
    }
    const id = el.id && !generated(el.id) ? el.id : ''
    return [roleOf(el), norm(labelOf(el)).slice(0, 60), el.tagName, el.getAttribute('type') || '', el.getAttribute('name') || '', id, el.getAttribute('href') || '', el.getAttribute('placeholder') || '', context].join('|')
  }
  const fps = () => ((window as any).__faroFp ||= {}) as Record<string, string>
  /**
   * What the control itself is, without the row around it: role, name and stable attributes. Empty when none of them
   * names it (an unlabeled icon button), so a guess among look-alikes is never made.
   */
  const coreOf = (el: Element) => {
    const id = el.id && !generated(el.id) ? el.id : ''
    const label = norm(labelOf(el)).slice(0, 60)
    const name = el.getAttribute('name') || ''
    const href = el.getAttribute('href') || ''
    const placeholder = el.getAttribute('placeholder') || ''
    if (!label && !name && !id && !href && !placeholder) return ''
    return [roleOf(el), label, el.tagName, el.getAttribute('type') || '', name, id, href, placeholder].join('|')
  }
  const cores = () => ((window as any).__faroCore ||= {}) as Record<string, string>
  /**
   * The element a ref names: the one tagged with it, or, when a re-render replaced it, the single element with the
   * same fingerprint; failing that, the single element that is the same control (role, name, attributes) while the
   * text of its row changed (a counter, a time). Never a guess among several. `strict` (secrets): only the tagged one.
   */
  const findRef = (ref: string, strict = false): Element | null => {
    const sel = '[data-faro-ref="' + ref + '"]'
    const tagged = document.querySelector(sel) || deepAll(sel, 1)[0] || null
    if (tagged || strict) return tagged
    const fp = fps()[ref]
    if (!fp) return null
    const rows = new Map<Element, string>()
    const visible = deepAll(ACT + ',' + STRUCT).filter((x) => isVisible(x))
    // The one element it is: tagged again with this ref unless a later reading gave it another (both then name it).
    const only = (same: Element[]) => {
      if (same.length !== 1) return null
      if (!same[0]!.getAttribute('data-faro-ref')) same[0]!.setAttribute('data-faro-ref', ref)
      return same[0]!
    }
    const exact = visible.filter((x) => fpOf(x, rows) === fp)
    if (exact.length) return only(exact)
    const core = cores()[ref]
    return core ? only(visible.filter((x) => coreOf(x) === core)) : null
  }

  /** The text near what is on screen (from half a screen above to two below), joined by block. */
  const visibleText = (limit: number) => {
    const BLOCK = 'p,div,li,td,th,tr,h1,h2,h3,h4,h5,h6,section,article,header,footer,nav,main,aside,form,ul,ol,table,blockquote,pre,dd,dt,figcaption,label,button,a'
    const out: string[] = []
    let size = 0
    let lastBlock: Element | null = null
    const rects = new Map<Element, boolean>()
    const near = (el: Element) => {
      let v = rects.get(el)
      if (v === undefined) {
        const r = el.getBoundingClientRect()
        v = r.width > 0 && r.height > 0 && r.bottom > -innerHeight / 2 && r.top < innerHeight * 2
        rects.set(el, v)
      }
      return v
    }
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n && size < limit; n = walker.nextNode()) {
      const t = norm(n.nodeValue)
      const p = n.parentElement
      if (!t || !p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) || !near(p)) continue
      const block = p.closest(BLOCK)
      out.push((out.length && block !== lastBlock ? '\n' : out.length ? ' ' : '') + t)
      size += t.length + 1
      lastBlock = block
    }
    return out.join('').slice(0, limit)
  }

  /** How long the page's DOM has been still (a MutationObserver installed on first use). */
  const quiet = () => {
    const w = window as any
    if (!w.__faroMO) {
      w.__faroLast = performance.now()
      w.__faroMO = new MutationObserver(() => {
        w.__faroLast = performance.now()
      })
      w.__faroMO.observe(document, { subtree: true, childList: true, characterData: true })
    }
    return { still: performance.now() - w.__faroLast, ready: document.readyState }
  }

  /**
   * Every name a press of this control can be read by, besides the label its own way of pressing gives it (the server
   * counts a press as buying when any of them reads as one: server/src/agents/step-guards.ts): its aria-label,
   * aria-labelledby, title and label, the text it shows and the text it holds, an input button's value, its alt, its
   * images' alts and its SVGs' titles, and what a click by a point reads (nameOf, else its icon hint). A field only by
   * its labels, placeholder and name, never by what is written in it; a rich text field of hers (HERS), or what holds
   * one, only as nameOf names it. Never in the way of the press: a page that breaks the reading gives no other names.
   */
  const pressNames = (el: Element): string[] => {
    try {
      return readNames(el)
    } catch {
      return []
    }
  }
  const readNames = (el: Element): string[] => {
    const attr = (n: string) => el.getAttribute(n) || ''
    const button = el.tagName === 'INPUT' && ['submit', 'button', 'reset', 'image'].includes((attr('type') || (el as HTMLInputElement).type || '').toLowerCase())
    let names: string[]
    if (isField(el) && !button) names = [attr('aria-label'), attr('aria-labelledby') && byIds(el, attr('aria-labelledby')), attr('title'), labelOf(el), (el.getAttribute('placeholder') || ''), attr('name')]
    else if (el.closest(HERS) || el.querySelector?.(HERS)) names = [attr('aria-label'), (el.getAttribute('placeholder') || '')]
    else {
      names = [attr('aria-label'), attr('aria-labelledby') && byIds(el, attr('aria-labelledby')), attr('title'), (el as HTMLElement).innerText, el.textContent || '', slotted(el), button ? (el as HTMLInputElement).value : '', attr('alt'), svgTitle(el), labelOf(el), nameOf(el) || iconHint(el)]
      for (const img of [...(el.querySelectorAll?.('img') ?? [])].slice(0, 8)) names.push((img as HTMLImageElement).alt)
      for (const title of [...(el.querySelectorAll?.('svg title') ?? [])].slice(0, 8)) names.push(title.textContent || '')
    }
    return [...new Set(names.map((n) => norm(n).slice(0, 200)).filter(Boolean))].slice(0, 24)
  }

  // Only control metadata, never a person's typed field values. Enter may submit the containing form.
  const connectionControl = (el: Element) => {
    const input = el as HTMLInputElement
    const tag = el.tagName.toLowerCase()
    const form = input.form || el.closest('form')
    const type = (el.getAttribute('type') || (tag === 'button' && form ? 'submit' : tag === 'input' ? 'text' : '')).toLowerCase()
    const name = (e: Element) => norm(e.getAttribute('aria-label') || e.getAttribute('title') || (e.tagName === 'INPUT' ? [...((e as HTMLInputElement).labels ?? [])].map(l => l.textContent || '').join(' ') || e.getAttribute('placeholder') || e.getAttribute('name') || '' : e.textContent || '')).slice(0, 120)
    const submits = form ? [...form.querySelectorAll('button:not([type]),button[type=submit],input[type=submit]')] : []
    return { tag, type, role: el.getAttribute('role') || tag, label: name(el),
      formLogin: !!form?.querySelector('input[type=password],input[autocomplete=username],input[autocomplete=current-password]'),
      submitLabel: submits.map(e => e.tagName === 'INPUT' ? e.getAttribute('value') || name(e) : name(e)).join(' · ').slice(0, 400),
      // Every name it and the button Enter presses in its form can be read by (pressNames), for the server's purchase check.
      names: pressNames(el), submitNames: submits[0] ? pressNames(submits[0]) : [] }
  }

  /**
   * The amounts a number written by a person can be: one, or two when a single separator stands before three digits
   * («1.250» is 1250 in Spanish and 1.25 in English). Empty when it is not a number. Each one exactly, as its digits
   * («1250», «1.25», «-0.5»): a long one is never rounded into another one.
   */
  const amounts = (raw: string): string[] => {
    const cleaned = String(raw ?? '')
      .replace(/[\u200b-\u200d\ufeff\s\u00a0'\u2019]/g, '')
      .replace(/^(?:US\$|CA\$|AU\$|S\/\.?|[$€£¥]|USD|EUR|GBP|PEN|MXN|ARS|COP|CLP)/i, '')
      .replace(/(?:US\$|CA\$|AU\$|S\/\.?|[$€£¥]|USD|EUR|GBP|PEN|MXN|ARS|COP|CLP)$/i, '')
    if (!/^[+-]?\d[\d.,]*$/.test(cleaned)) return []
    const negative = cleaned.startsWith('-')
    const body = cleaned.replace(/^[+-]/, '')
    const read = (s: string) => {
      if (!/^\d+(?:\.\d+)?$/.test(s)) return []
      const [whole, part = ''] = s.split('.')
      const tail = part.replace(/0+$/, '')
      const digits = `${whole!.replace(/^0+(?=\d)/, '')}${tail ? `.${tail}` : ''}`
      return [negative && /[1-9]/.test(digits) ? `-${digits}` : digits]
    }
    // Both: the last one is the decimal point and the other groups thousands.
    if (body.includes(',') && body.includes('.')) {
      const point = body.lastIndexOf(',') > body.lastIndexOf('.') ? ',' : '.'
      return read(body.split(point === ',' ? '.' : ',').join('').replace(point, '.'))
    }
    const sep = body.includes(',') ? ',' : body.includes('.') ? '.' : ''
    if (!sep) return read(body)
    const parts = body.split(sep)
    const grouped = !parts[0]!.startsWith('0') && parts[0]!.length <= 3 && parts.slice(1).every((p) => p.length === 3)
    if (parts.length > 2) return grouped ? read(parts.join('')) : []
    return grouped ? [...read(parts.join('')), ...read(`${parts[0]}.${parts[1]}`)] : read(`${parts[0]}.${parts[1]}`)
  }

  /** A date as written: its year, and its other two parts in the order they were written (`ymd`: the year first). */
  const dateParts = (raw: string): { y: number; a: number; b: number; ymd: boolean } | null => {
    const s = String(raw ?? '').trim()
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s)
    if (m) return { y: Number(m[1]), a: Number(m[2]), b: Number(m[3]), ymd: true }
    m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s)
    if (m) {
      const y = Number(m[3])
      return { y: y < 100 ? 2000 + y : y, a: Number(m[1]), b: Number(m[2]), ymd: false }
    }
    if (/^\d{8}$/.test(s)) {
      const first4 = Number(s.slice(0, 4))
      if (first4 >= 1900 && first4 <= 2199) return { y: first4, a: Number(s.slice(4, 6)), b: Number(s.slice(6, 8)), ymd: true }
      const last4 = Number(s.slice(4, 8))
      if (last4 >= 1900 && last4 <= 2199) return { y: last4, a: Number(s.slice(0, 2)), b: Number(s.slice(2, 4)), ymd: false }
    }
    return null
  }

  /**
   * Two dates are the same day: written in the same order, part for part; in another order (a date field keeps it as
   * 2026-03-12), only when the day and the month can be told apart. 03/12/2026 is 12 March or 3 December, whichever
   * the page took.
   */
  const sameDate = (x: { y: number; a: number; b: number; ymd: boolean }, z: { y: number; a: number; b: number; ymd: boolean }) => {
    if (x.y !== z.y) return false
    if (x.ymd === z.ymd) return x.a === z.a && x.b === z.b
    const monthDay = (d: { a: number; b: number; ymd: boolean }) => (d.ymd ? [d.a, d.b] : d.a > 12 ? [d.b, d.a] : d.b > 12 || d.a === d.b ? [d.a, d.b] : undefined)
    const [mx, mz] = [monthDay(x), monthDay(z)]
    return !!mx && !!mz && mx[0] === mz[0] && mx[1] === mz[1]
  }

  /** A country code in front of a phone, as a page writes it: «+34 600 123 456». */
  const COUNTRY_CODE = /^\+\d{1,3}[\s.\-]+(?=\d)/
  /** What a phone, a card or an amount is typed with: digits and what parts them. */
  const PHONE_TYPED = /^[\s+\-().,/$€£¥\d]+$/
  /** A number written with digits and the signs that group them, and nothing else. */
  const LONG_NUMBER = /^[\s+\-().,'\u2019/\d]+$/

  /**
   * Whether `actual` (from an input or contenteditable) holds `expected` as the page formats it: spaces, case, a
   * phone's separators and country code, a currency sign, the date's separators. Never an amount or a day it could
   * have read otherwise: «1.250» kept as 1,25, «03/12/2026» kept as a date in the other order. Kept as it was typed,
   * it is what was typed, whatever the page reads it as.
   */
  const typedMatches = (actual: unknown, expected: unknown, inputType?: string): boolean => {
    const clean = (x: unknown) =>
      String(x ?? '')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .replace(/[\s\u00a0]+/g, ' ')
        .trim()
    const exp = clean(expected)
    const act = clean(actual)
    if (!exp) return act === ''
    if (!act) return false
    if (act.toLowerCase() === exp.toLowerCase()) return true
    const digits = (s: string) => s.replace(/\D/g, '')
    const expDigits = digits(exp)
    const phoneLike = inputType !== 'date' && PHONE_TYPED.test(exp)
    // A phone typed without its country code, which the page writes in front of the same digits.
    if (phoneLike && !exp.startsWith('+') && expDigits.length >= 6 && COUNTRY_CODE.test(act) && digits(act.replace(COUNTRY_CODE, '')) === expDigits) return true
    const da = dateParts(act)
    const de = dateParts(exp)
    if (da && de) return sameDate(da, de)
    // A long number (an account, a card, a reference, an exact amount) is its digits, one by one, whatever signs group
    // them, and where its decimal point is: the last of «.» and «,» when it has both, the one it has once; a sign that
    // comes more than once only groups. And whether it is below zero: a minus before it, or brackets around it as an
    // account writes a debt; a field that dropped or added one holds another amount.
    if (LONG_NUMBER.test(exp) && expDigits.length > 15) {
      const parts = (s: string) => {
        const dots = s.split('.').length - 1
        const commas = s.split(',').length - 1
        const point = dots && commas ? (s.lastIndexOf(',') > s.lastIndexOf('.') ? ',' : '.') : dots === 1 && !commas ? '.' : commas === 1 && !dots ? ',' : ''
        const at = point ? s.lastIndexOf(point) : s.length
        return `${digits(s.slice(0, at))}.${digits(s.slice(at + 1)).replace(/0+$/, '')}`
      }
      const negative = (s: string) => /^[-−]/.test(s) || /^\(.*\)$/.test(s)
      return negative(act) === negative(exp) && parts(act) === parts(exp)
    }
    // An amount is the one it is: when the page's could be another one, it is not confirmed.
    const na = amounts(act)
    const ne = amounts(exp)
    if (na.length && ne.length) return ne.length === 1 && na.includes(ne[0]!)
    if (act.includes(exp) || act.toLowerCase().includes(exp.toLowerCase())) return true
    if (phoneLike && expDigits.length >= 2 && digits(act) === expDigits) return true
    const stripFmt = (s: string) => s.toLowerCase().replace(/[\s\-_/.()]+/g, '')
    const se = stripFmt(exp)
    const sa = stripFmt(act)
    if (se.length >= 3 && /[a-z0-9]/i.test(se) && !/^\d+$/.test(se) && sa.includes(se)) return true
    return false
  }

  const VERIF_COVER_RE = /\b(captcha|turnstile|recaptcha|hcaptcha|arkose|datadome|perimeterx|challenge|verificaci[oó]n humana|verify you are human|anti-?bot)\b/i
  const LOAD_COVER_RE = /\b(spinner|loading|loader|cargando|espera|skeleton|busy|progress(?:bar)?|backdrop)\b/i

  const coverKindOf = (over: Element | null): 'verification' | 'loading' | 'overlay' => {
    let cur: Element | null = over
    for (let depth = 0; cur && depth < 5; depth++, cur = parentOf(cur)) {
      const role = (cur.getAttribute('role') || '').toLowerCase()
      const cls = typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''
      const src = cur.getAttribute('src') || ''
      const title = cur.getAttribute('title') || ''
      const aria = cur.getAttribute('aria-label') || ''
      const text = norm((cur as HTMLElement).innerText || cur.textContent || '').slice(0, 120)
      const bag = `${cur.tagName} ${cur.id || ''} ${cls} ${aria} ${title} ${src} ${text}`
      if (VERIF_COVER_RE.test(bag)) return 'verification'
      if (
        role === 'progressbar' ||
        cur.getAttribute('aria-busy') === 'true' ||
        cur.tagName === 'PROGRESS' ||
        ((role === 'status' || LOAD_COVER_RE.test(bag)) && !cur.querySelector?.('button,a[href],input'))
      ) {
        return 'loading'
      }
    }
    return 'overlay'
  }

  return { ACT, CONTAINER, STRUCT, HERS, sensitiveText, isPasswordField, isSecret, codeText, codeBoxes, isCode, codeNamed, isVisible, norm, labelOf, nameOf, textOf, roleOf, describeShort, parentOf, flatParent, reaches, deepAll, deepHit, scroller, noteScroll, scrollVersion, scrolledAt, scrolledSince, fpOf, fps, coreOf, cores, findRef, visibleText, quiet, hintWords, iconHint, standIn, pointerOnes, pressNames, connectionControl, typedMatches, coverKindOf }
}

export type Lib = ReturnType<typeof pageLib>

/** A page script: `fn(L, arg)` with the helpers, as source to run in the page. */
export function pageScript<A>(fn: (L: Lib, arg: A) => unknown, arg: A): string {
  return `(${fn.toString()})((${pageLib.toString()})(), ${JSON.stringify(arg ?? null)})`
}

// ── The outline ──

export interface OutlineLine {
  ref: string
  depth: number
  line: string
  /** Distance in pixels from the visible part of the page (0: on screen). */
  dist: number
  /** Where it is when off screen. */
  dir: '' | 'up' | 'down'
}

export interface OutlineResult {
  url: string
  title: string
  doc: string
  text: string
  /** The text is the part around the view, not the whole page. */
  textWindow: boolean
  lines: OutlineLine[]
  /** The highest ref number used, so refs never repeat on the next page. */
  n: number
  scroll: { y: number; height: number; view: number }
}

/*
 * The page as an accessibility outline (what Codex calls the AX state): landmarks, headings and every element one
 * can act on, each with its role, accessible name and state, and a ref that stays the same for that element while
 * the page lives (`data-faro-ref`). Indentation follows landmarks, dialogs and forms. Secrets are never reported.
 * Refs keep counting from `base` across pages of the same window: a ref from an earlier page never names an element
 * of this one.
 */
export function outline(L: Lib, o: { prefix: string; fullText: boolean; base: number }): OutlineResult {
  const w = window as any
  // Visible elements, labels standing in for their hidden inputs, then what only a pointer cursor marks.
  const found = L.deepAll(L.ACT + ',' + L.STRUCT + ',label', 6000).filter((el) => (el.tagName === 'LABEL' && !el.matches(L.ACT) ? !!L.standIn(el) : L.isVisible(el)))
  const pointers = new Set(L.pointerOnes(new Set(found), 300))
  // In page order, the pointer ones among the rest.
  const keep = new Set([...found, ...pointers])
  const all = (pointers.size ? L.deepAll('*', 20000).filter((el) => keep.has(el)) : found).slice(0, 2500)
  const containers = new Set(all.filter((el) => el.matches(L.CONTAINER)))
  let n = Math.max(Number(w.__faroRefN) || 0, o.base)
  const fps = L.fps()
  const cores = L.cores()
  const rows = new Map<Element, string>()
  const seen = new Set<string>()
  const lines: OutlineLine[] = []
  const vh = innerHeight
  const vw = innerWidth
  const q = (t: unknown) => '"' + L.norm(t).slice(0, 90).replace(/"/g, "'") + '"'
  // A framework drew an element again (a new node for the same «Archivar» of the same row): it gets its old ref back
  // when exactly one new element and exactly one vanished ref share the fingerprint, so a ref read before keeps
  // working and the diff does not show it as gone and new.
  const live = new Set(L.deepAll('[data-faro-ref]', 20000).map((x) => x.getAttribute('data-faro-ref')))
  const freshFp = new Map<Element, string>()
  const freshCount = new Map<string, number>()
  for (const el of all) {
    if (el.hasAttribute('data-faro-ref')) continue
    const fp = L.fpOf(el, rows)
    freshFp.set(el, fp)
    freshCount.set(fp, (freshCount.get(fp) ?? 0) + 1)
  }
  const orphans = new Map<string, string[]>()
  if (freshFp.size)
    for (const [r, fp] of Object.entries(fps)) {
      if (live.has(r) || !freshCount.has(fp)) continue
      const list = orphans.get(fp) ?? []
      list.push(r)
      orphans.set(fp, list)
    }
  for (const el of all) {
    const h = el as HTMLInputElement
    let ref = el.getAttribute('data-faro-ref')
    // A page that cloned a tagged element: the copy gets its own ref.
    if (!ref || seen.has(ref)) {
      const fp = freshFp.get(el)
      const back = fp && freshCount.get(fp) === 1 && orphans.get(fp)?.length === 1 ? orphans.get(fp)![0]! : undefined
      ref = back && !seen.has(back) && !live.has(back) ? back : o.prefix + 'e' + ++n
      el.setAttribute('data-faro-ref', ref)
    }
    seen.add(ref)
    fps[ref] = freshFp.get(el) ?? L.fpOf(el, rows)
    cores[ref] = L.coreOf(el)
    let depth = 0
    for (let a = L.parentOf(el); a && depth < 6; a = L.parentOf(a)) if (containers.has(a)) depth++
    // A label standing in for its hidden input: the input's role, type and state, the label's name and place.
    const stand = L.standIn(el)
    const h2 = (stand ?? el) as HTMLInputElement
    const tag = stand ? 'INPUT' : el.tagName
    const type = ((stand ?? el).getAttribute('type') || '').toLowerCase()
    const role = pointers.has(el) ? 'generic-clickable' : L.roleOf(stand ?? el)
    let line = '[' + ref + '] ' + role
    if (role === 'heading') line += tag[0] === 'H' ? ' ' + tag[1] : ''
    // Landmarks and forms are named only by their own label, not by all the text inside (that would churn diffs).
    // A rich text field she typed in by hand and has not given (L.HERS) is named, never read.
    const mine = (el as HTMLElement).isContentEditable && !!el.closest(L.HERS)
    const name = el.matches(L.CONTAINER) ? el.getAttribute('aria-label') || el.getAttribute('title') || '' : mine ? el.getAttribute('aria-label') || el.getAttribute('placeholder') || '' : L.labelOf(el)
    if (name) line += ' ' + q(name)
    else if (!el.matches(L.CONTAINER) && !/^(heading|iframe)$/.test(role) && !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
      // An icon-only control: what its test id, icon or class says, marked as a hint (not its name).
      const hint = L.iconHint(el)
      line += hint ? ' (sin nombre; pista: ' + hint + ')' : ' (sin nombre)'
    }
    if (tag === 'A') {
      const raw = el.getAttribute('href') || ''
      if (raw && !/^javascript:/i.test(raw)) {
        let shown = raw
        try {
          const u = new URL((el as HTMLAnchorElement).href)
          shown = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href
        } catch {}
        line += ' → ' + shown.slice(0, 120)
      }
    }
    const secret = L.isSecret(el)
    if ((tag === 'INPUT' || tag === 'TEXTAREA') && !['submit', 'button', 'checkbox', 'radio', 'reset', 'image', 'file'].includes(type)) {
      if (el.hasAttribute('data-faro-secret')) line += ' (rellenado por el cofre)'
      else if (el.hasAttribute('data-faro-person')) line += ' (lo escribió tu persona)'
      else if (secret && L.isCode(el)) {
        // A one-time code's field says so, and which box of how many it is when the code is written a character to a box.
        const boxes = L.codeBoxes(el)
        const [box, of] = [boxes.indexOf(h) + 1, boxes.length]
        line += of ? ` (sensible: código de un solo uso, casilla ${box} de ${of})` : ' (sensible: código de un solo uso)'
      } else if (secret) line += ' (sensible: solo tu persona o el cofre)'
      else if (h.value) line += ' value=' + q(String(h.value).slice(0, 60))
    } else if (mine) line += ' (lo escribió tu persona)'
    else if ((el as HTMLElement).isContentEditable && (el as HTMLElement).innerText && !name) line += ' value=' + q((el as HTMLElement).innerText.slice(0, 60))
    if (tag === 'SELECT') {
      const s = el as HTMLSelectElement
      line += ' = ' + q(s.selectedOptions[0]?.text || '') + ' (opciones: ' + [...s.options].slice(0, 12).map((x) => x.text.trim()).join(' | ') + (s.options.length > 12 ? ' …' : '') + ')'
    }
    if (type === 'file') line += h2.files?.length ? ' (' + h2.files.length + ' archivo(s))' : ' (subir archivo)'
    if (type === 'checkbox' || type === 'radio' || el.hasAttribute('aria-checked')) line += h2.checked || el.getAttribute('aria-checked') === 'true' ? ' ✓' : ' ☐'
    const st: string[] = []
    if (el.getAttribute('aria-expanded')) st.push(el.getAttribute('aria-expanded') === 'true' ? 'abierto' : 'cerrado')
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) st.push('actual')
    if (h2.required || el.getAttribute('aria-required') === 'true') st.push('obligatorio')
    if (el.getAttribute('aria-invalid') === 'true') st.push('con error')
    if (h2.disabled || el.getAttribute('aria-disabled') === 'true') st.push('desactivado')
    if ((el.getRootNode() as Document | ShadowRoot).activeElement === el) st.push('con foco')
    if (st.length) line += ' (' + st.join(', ') + ')'
    const r = el.getBoundingClientRect()
    const dir: OutlineLine['dir'] = r.bottom <= 0 ? 'up' : r.top >= vh ? 'down' : ''
    const dist = dir === 'up' ? -r.bottom + 1 : dir === 'down' ? r.top - vh + 1 : r.right <= 0 || r.left >= vw ? 1 : 0
    lines.push({ ref, depth, line, dist, dir })
  }
  w.__faroRefN = n
  w.__faroDoc = w.__faroDoc || Math.random().toString(36).slice(2)
  const body = (document.body?.innerText || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const limit = o.fullText ? 40000 : 6000
  const textWindow = !o.fullText && body.length > limit
  let text = textWindow ? L.visibleText(limit) : body.slice(0, limit)
  // What she typed by hand in a rich text field while she held the window is not read back to the agent until she gives it (L.HERS).
  for (const el of document.querySelectorAll(L.HERS)) {
    const typed = (el as HTMLElement).isContentEditable ? (el as HTMLElement).innerText.trim() : ''
    if (typed.length > 1) text = text.split(typed).join('(lo escribió tu persona)')
  }
  const de = document.scrollingElement || document.documentElement
  return { url: location.href, title: document.title, doc: w.__faroDoc, text, textWindow, lines, n, scroll: { y: Math.round(de.scrollTop), height: Math.round(de.scrollHeight), view: vh } }
}

/**
 * The lines that fit `budget` characters: the ones on screen first, then the nearest above and below; shown in page
 * order, with how many were left out on each side.
 */
export function fitOutline(lines: OutlineLine[], budget: number): { shown: OutlineLine[]; up: number; down: number } {
  const cost = (l: OutlineLine) => l.line.length + l.depth * 2 + 1
  const total = lines.reduce((s, l) => s + cost(l), 0)
  if (total <= budget) return { shown: lines, up: 0, down: 0 }
  const order = lines.map((l, i) => i).sort((a, b) => lines[a]!.dist - lines[b]!.dist || a - b)
  const keep = new Set<number>()
  let used = 0
  for (const i of order) {
    const c = cost(lines[i]!)
    if (used + c > budget) {
      if (lines[i]!.dist === 0) continue
      break
    }
    keep.add(i)
    used += c
  }
  let up = 0
  let down = 0
  const shown: OutlineLine[] = []
  lines.forEach((l, i) => {
    if (keep.has(i)) shown.push(l)
    else if (l.dir === 'up') up++
    else down++
  })
  return { shown, up, down }
}

/** Changes between two outlines of the same page, by ref (+ new, ~ changed, - gone). */
export function outlineDiff(prev: Map<string, string>, next: { ref: string; line: string }[]): { added: string[]; changed: string[]; removed: string[] } {
  const seen = new Set<string>()
  const added: string[] = []
  const changed: string[] = []
  for (const l of next) {
    seen.add(l.ref)
    const old = prev.get(l.ref)
    if (old === undefined) added.push(l.line)
    else if (old !== l.line) changed.push(l.line)
  }
  const removed = [...prev].filter(([ref]) => !seen.has(ref)).map(([, line]) => line)
  return { added, changed, removed }
}

/**
 * Text lines that appeared since the last reading of the same page, and how many went (a message shown, a total
 * updated, an error under a field): what the element diff alone misses, so «nothing changed» is never said wrongly.
 */
export function textChanges(prev: string, next: string, max = 20): { added: string[]; removed: number } {
  const lines = (t: string) => String(t ?? '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l && l.length < 400)
  const before = new Set(lines(prev))
  const now = lines(next)
  const after = new Set(now)
  const added: string[] = []
  for (const l of now) if (!before.has(l) && !added.includes(l)) added.push(l)
  let removed = 0
  for (const l of before) if (!after.has(l)) removed++
  return { added: added.slice(0, max).map((l) => (l.length > 160 ? l.slice(0, 159) + '…' : l)), removed }
}

/** What the agent was given of a page the last time it read it. */
export interface ReadingSeen {
  doc: string
  /** The lines it was shown, by ref. */
  lines: Map<string, string>
  /** Part of the page's elements did not fit. */
  partial: boolean
  /** Where the page was scrolled to. */
  scrollY: number
  text: string
}

/**
 * What changed between the last reading the agent was given and this one, when a diff says it truly: the same
 * document and, if either reading did not fit whole, the same scroll position (what is shown is then the same part
 * of the page). Compared among the lines shown; «gone» only for what is not on the page at all any more (`all`), never
 * for what is merely off the part shown. `undefined`: the readings cannot be compared, the whole one is given.
 * `few`: the changes are few enough to be given instead of the whole reading.
 */
export function readingChanges(
  prev: ReadingSeen | undefined,
  next: { doc: string; shown: { ref: string; line: string }[]; all: { ref: string }[]; partial: boolean; scrollY: number; text: string },
): { added: string[]; changed: string[]; removed: string[]; text: { added: string[]; removed: number }; unchanged: boolean; few: boolean } | undefined {
  if (!prev || prev.doc !== next.doc) return undefined
  if ((prev.partial || next.partial) && prev.scrollY !== next.scrollY) return undefined
  const d = outlineDiff(prev.lines, next.shown)
  const here = new Set(next.all.map((l) => l.ref))
  const removed = [...prev.lines].filter(([ref]) => !here.has(ref)).map(([, line]) => line)
  const text = textChanges(prev.text, next.text)
  const n = d.added.length + d.changed.length + removed.length
  return { added: d.added, changed: d.changed, removed, text, unchanged: !n && !text.added.length && !text.removed, few: n * 2 < next.shown.length || (!n && next.shown.length > 0) }
}

/** Her «Listo, sigue»: what she typed by hand in this frame is given to the agent (L.HERS no longer holds it). */
export function giveTyped(L: Lib) {
  for (const el of L.deepAll('[data-faro-person]', 20000)) el.setAttribute('data-faro-given', '1')
  return true
}

// ── Page scripts of the actions ──

/** What is under a point of the page (CSS pixels): the element one can act on there, for a click by x/y. */
export function pointProbe(L: Lib, a: { x: number; y: number; since?: number }) {
  const hit = L.deepHit(a.x, a.y)
  if (!hit) return null
  let act: Element | null = hit
  while (act && !act.matches(L.ACT)) act = L.parentOf(act)
  const el = (act ?? hit) as HTMLInputElement
  const tag = el.tagName.toLowerCase()
  const frame = hit.tagName === 'IFRAME' ? (hit as HTMLIFrameElement).src : location.href
  return {
    ...L.connectionControl(el),
    tag,
    type: (el.getAttribute('type') || '').toLowerCase(),
    role: L.roleOf(el),
    label: L.norm(L.nameOf(el) || L.iconHint(el)).slice(0, 90),
    sensitive: L.isSecret(el) || L.isSecret(hit),
    submit: false,
    frameUrl: frame,
    /** The point is over a frame: what a click there reaches is inside it. */
    framed: hit.tagName === 'IFRAME' || hit.tagName === 'FRAME',
    /** Role and short name of what a click there lands on, for the agent to see whether it hit what it meant. */
    under: L.describeShort(el),
    /** With `since` (a scroll version, see viewState): what is drawn there scrolled after it. */
    moved: a.since !== undefined && L.scrolledSince(hit, a.since),
  }
}

export interface ViewState {
  /** The scroll version (pageLib `scrolls`). */
  n: number
  x: number
  y: number
  w: number
  h: number
}

/**
 * How this document is scrolled and sized now: what a picture of it is tied to. `settle`: her wheel was just sent to
 * the page, and the picture shows a scroll before the page's own numbers do; a drawn frame is waited for first.
 */
export async function viewState(L: Lib, a: { settle?: boolean } | null): Promise<ViewState> {
  if (a?.settle)
    await new Promise<void>((done) => {
      requestAnimationFrame(() => requestAnimationFrame(() => done()))
      setTimeout(done, 80)
    })
  return { n: L.scrollVersion(), x: Math.round(scrollX), y: Math.round(scrollY), w: innerWidth, h: innerHeight }
}

/** What a screenshot is a picture of: the document and its address, and how the page and each of its frames were scrolled and sized. */
export interface Pictured {
  doc: string
  url: string
  view: ViewState
  /** Each frame inside the page, by Chromium's own name for it: how its document was scrolled. */
  frames: Record<string, string>
}

/**
 * Is `now` still what the screenshot `shot` shows? 'page': another document or address (its pixels are of another
 * page). 'scroll': the same page, scrolled or resized since (its pixels are of another part of it). A frame that
 * came or went since does not count: only one that is in both and scrolled.
 */
export function pictureMoved(shot: Pictured, now: Pictured): 'page' | 'scroll' | undefined {
  if (shot.doc !== now.doc || shot.url !== now.url) return 'page'
  const a = shot.view
  const b = now.view
  if (a.x !== b.x || a.y !== b.y || a.w !== b.w || a.h !== b.h) return 'scroll'
  for (const [frame, at] of Object.entries(shot.frames)) if (frame in now.frames && now.frames[frame] !== at) return 'scroll'
  return undefined
}

/**
 * Whether this document still says one of `values` (what the Cofre wrote into it): in a field, in its text (shown or
 * not, across the elements it is split among), or in an attribute a reading would quote (a name, a title, a
 * placeholder). Spacing aside: a value drawn a character at a time is the same value, and a long number (a card) is
 * the same number with its digits grouped by hyphens or full stops. Run in a world of its own (agent-browser.ts
 * secretGone), where the page's scripts cannot answer in its place; a tag or a field's type, which the page can
 * change, decide nothing here.
 */
export function holdsValue(L: Lib, a: { values: string[] }) {
  const squash = (t: unknown) => String(t ?? '').replace(/\s+/g, '')
  const ungroup = (t: string) => t.replace(/[.\-\u2010-\u2015]/g, '')
  const values = a.values.map(squash).filter(Boolean)
  const numbers = values.map(ungroup).filter((v) => /^\d{8,}$/.test(v))
  const says = (t: unknown) => {
    const said = typeof t === 'string' ? squash(t) : ''
    return !!said && (values.some((v) => said.includes(v)) || (numbers.length > 0 && numbers.some((n) => ungroup(said).includes(n))))
  }
  const textOf = (root: Document | ShadowRoot) => {
    let out = ''
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.parentElement?.tagName ?? '')) out += n.nodeValue
    return out
  }
  if (says(textOf(document))) return true
  return L.deepAll('*', 50000).some((el) => says((el as HTMLInputElement).value) || (!!el.shadowRoot && says(textOf(el.shadowRoot))) || [...el.attributes].some((attr) => says(attr.value)))
}

/** Whether `words` say `text`, case and spacing aside (as `textShown` and `findText` look for it in the page). */
export function saysText(words: string, text: string): boolean {
  const flat = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase()
  return !!flat(text) && flat(words).includes(flat(text))
}

/**
 * `text` with `mark` wherever it says one of `values` (the secrets the Cofre wrote into the page): whole, with the
 * quotes a reading turns into apostrophes, or cut where a reading cuts what it quotes (the start of the value before
 * a closing quote, «…» or the end; its end after «…»). A short value (a card's code) only as itself, never inside a
 * longer number or word. A long number (a card) also as a page draws it, its digits grouped by spaces, hyphens or
 * full stops: the whole stretch is one mark.
 */
export function withoutValues(text: string, values: readonly string[], mark: string): string {
  const wordy = /[\p{L}\p{N}]/u
  let out = text
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (value.length < 3) continue
    const digits = value.replace(/[\s.\-\u2010-\u2015]/g, '')
    if (/^\d{8,}$/.test(digits)) out = out.replace(new RegExp([...digits].join('[\\s.\\-\\u2010-\\u2015]{0,3}'), 'g'), mark)
    for (const said of new Set([value, value.replace(/"/g, "'")])) {
      if (value.length < 6) {
        let whole = ''
        let at = 0
        for (let i = out.indexOf(said); i >= 0; i = out.indexOf(said, i + said.length)) {
          if ((wordy.test(out[i - 1] ?? '') && wordy.test(said[0]!)) || (wordy.test(out[i + said.length] ?? '') && wordy.test(said.at(-1)!))) continue
          whole += out.slice(at, i) + mark
          at = i + said.length
        }
        out = whole + out.slice(at)
        continue
      }
      out = out.split(said).join(mark)
      // Its first characters, up to where a reading cut it.
      const head = said.slice(0, 4)
      for (let i = out.indexOf(head); i >= 0; i = out.indexOf(head, i + 1)) {
        let n = 4
        while (n < said.length && out[i + n] === said[n]) n++
        if (i + n === out.length || '"»…'.includes(out[i + n]!)) out = out.slice(0, i) + mark + out.slice(i + n)
      }
      // Its last characters, after the «…» of a block quoted from its middle.
      const tail = said.slice(-4)
      for (let i = out.indexOf(tail); i >= 0; i = out.indexOf(tail, i + 1)) {
        const end = i + 4
        let from = i
        while (end - from < said.length && out[from - 1] === said[said.length - 1 - (end - from)]) from--
        if (out[from - 1] === '…') out = out.slice(0, from) + mark + out.slice(end)
      }
    }
  }
  return out
}

/**
 * In a frame's parent: waits for that frame to say a point of its own (the nonce names the question) and keeps, in
 * `slot`, where that point is in this document and what is over the frame there. Window.postMessage names the frame
 * by its WindowProxy even across origins; only numbers cross this short-lived channel, no page text or authority.
 */
export function framePoint(L: Lib, a: { nonce: string; slot: string }) {
  ;(window as any)[a.slot] = new Promise((resolve) => {
    const finish = (value: unknown) => {
      clearTimeout(timer)
      removeEventListener('message', listener)
      resolve(value)
    }
    const listener = (event: MessageEvent) => {
      const d = event.data
      if (d?.faroCursor !== a.nonce) return
      const owner = L.deepAll('iframe,frame', 2000).find((el) => (el as HTMLIFrameElement).contentWindow === event.source) as HTMLIFrameElement | undefined
      if (!owner || ![d.x, d.y, d.w, d.h].every(Number.isFinite) || d.w <= 0 || d.h <= 0) return finish(null)
      const r = owner.getBoundingClientRect()
      const x = r.left + ((owner.clientLeft + (d.x * owner.clientWidth) / d.w) * r.width) / owner.offsetWidth
      const y = r.top + ((owner.clientTop + (d.y * owner.clientHeight) / d.h) * r.height) / owner.offsetHeight
      const hit = L.deepHit(x, y)
      // `out`: that point of the frame is not on screen here; `cover`: something of this document is over it.
      finish({ x, y, out: !hit, cover: hit && hit !== owner ? L.describeShort(hit) : '' })
    }
    const timer = setTimeout(() => finish(null), 350)
    addEventListener('message', listener)
  })
  return true
}

/** Her wheel is about to scroll whatever is under this point (fractions of the view): where each scroller there is now is noted first. */
export function wheelTrack(L: Lib, a: { x: number; y: number }) {
  for (let x = L.deepHit(a.x * innerWidth, a.y * innerHeight); x; x = L.flatParent(x)) if (x.scrollHeight > x.clientHeight + 1 || x.scrollWidth > x.clientWidth + 1) L.noteScroll(x, true)
  return L.scrollVersion()
}

/**
 * Her tap was made on a picture taken at scroll version `n`, at (x, y) of it (fractions of the view). The page may
 * have scrolled since (her own flick still arriving, the page moving by itself): this is the point where the same
 * CONTENT is now, so the tap lands on what she saw and not on what slid under her finger. What stays put on screen
 * (a fixed bar, a header stuck to the top) keeps its point. `null`: it cannot be told (that part of the page went
 * out of view, or how far it moved is not known) and the tap must not be guessed.
 * `to`: the picture was taken while the page scrolled from version `n` to this one, and shows it somewhere between:
 * the tap is placed only when both ends put it on the same element.
 * `settle`: input of hers was just sent to the page; its scrolling is waited for (a frame or two) before measuring.
 */
export async function tapPoint(L: Lib, a: { x: number; y: number; n: number; to: number; settle: boolean }): Promise<{ x: number; y: number } | null> {
  let now = L.scrollVersion()
  if (a.settle) {
    const frame = () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
        setTimeout(done, 80)
      })
    for (let i = 0; i < 6; i++) {
      await frame()
      const next = L.scrollVersion()
      if (next === now) break
      now = next
    }
  }
  if (now === a.n) return { x: a.x, y: a.y }
  const page = L.scroller()
  const px = a.x * innerWidth
  const py = a.y * innerHeight
  /** How far what is drawn at `el` moved on screen since version `n`; null when not known. */
  const shift = (el: Element | null, n: number) => {
    let dx = 0
    let dy = 0
    for (let x = el; x; x = L.flatParent(x)) {
      if (x !== page) {
        const was = L.scrolledAt(x, n)
        if (was === undefined) return null
        if (was) {
          dx += x.scrollLeft - was.x
          dy += x.scrollTop - was.y
        }
      }
      const style = getComputedStyle(x)
      if (style.position === 'fixed') return { dx, dy }
      if (style.position === 'sticky') {
        // Stuck to the top or the bottom of the view: it stays where it is while the page scrolls under it.
        const r = x.getBoundingClientRect()
        const top = parseFloat(style.top)
        const bottom = parseFloat(style.bottom)
        if ((Number.isFinite(top) && Math.abs(r.top - top) < 1.5) || (Number.isFinite(bottom) && Math.abs(innerHeight - r.bottom - bottom) < 1.5)) return { dx, dy }
      }
    }
    const was = L.scrolledAt(page, n)
    if (was === undefined) return null
    return was ? { dx: dx + page.scrollLeft - was.x, dy: dy + page.scrollTop - was.y } : { dx, dy }
  }
  /** Where the point of a picture of version `n` is now: right when what is there moved exactly as far as the point was moved for. */
  const place = (n: number) => {
    let q = { x: px, y: py }
    for (let i = 0; i < 4; i++) {
      if (!(q.x >= 0 && q.y >= 0 && q.x < innerWidth && q.y < innerHeight)) return null
      const d = shift(L.deepHit(q.x, q.y), n)
      if (!d) return null
      const next = { x: px - d.dx, y: py - d.dy }
      if (Math.abs(next.x - q.x) < 0.5 && Math.abs(next.y - q.y) < 0.5) return q
      q = next
    }
    return null
  }
  const at = place(a.to)
  if (!at) return null
  if (a.to !== a.n) {
    const other = place(a.n)
    if (!other || L.deepHit(other.x, other.y) !== L.deepHit(at.x, at.y)) return null
  }
  return { x: at.x / innerWidth, y: at.y / innerHeight }
}

/**
 * After a key: a scroll it started (End, PageDown, Space, an in-page link) goes as with her own key, smoothly, a frame
 * at a time. Waits until nothing in this document has scrolled for a few drawn frames (and `still` ms), up to `cap`
 * ms, so what is read next is where the page stopped and not a point on its way; a key that scrolled nothing costs
 * those few frames. Says whether anything scrolled meanwhile.
 */
export async function scrollStill(L: Lib, a: { cap: number; still: number; observeFor?: number }) {
  const frame = () =>
    new Promise<void>((done) => {
      requestAnimationFrame(() => done())
      setTimeout(done, 50)
    })
  const start = performance.now()
  const first = L.scrollVersion()
  let n = first
  let since = start
  let frames = 0
  // A routed app can keep its old section on screen while changing the address. Compare rendered
  // content locally; neither the old text nor any form values are returned by this observation.
  const sectionText = () => {
    const main = Array.from(document.querySelectorAll<HTMLElement>('main,[role="main"],[role="tabpanel"],article')).find((el) => el.getClientRects().length)
    return ((main || document.body)?.innerText ?? '').slice(0, 16000)
  }
  const visibleAnchor = () => {
    const el = location.hash && document.querySelector(':target')
    if (!el) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight && getComputedStyle(el).visibility === 'visible'
  }
  const original = location.href
  const before = a.observeFor ? sectionText() : ''
  let checkedAt = 0
  let confirmedRoute: string | undefined
  while (performance.now() - start < a.cap) {
    await frame()
    const now = performance.now()
    const route = a.observeFor && location.href !== original ? location.href : undefined
    if (route && now - checkedAt >= 80) {
      checkedAt = now
      const text = sectionText()
      confirmedRoute = text.trim() && text !== before ? route : undefined
    }
    const next = L.scrollVersion()
    if (next !== n) {
      n = next
      since = now
      frames = 0
    } else if (++frames >= 3 && now - since >= a.still && now - start >= (a.observeFor ?? 0)) {
      const atAnchor = route && original.split('#')[0] === route.split('#')[0] && visibleAnchor()
      if (!route || confirmedRoute === route || atAnchor) break
    }
  }
  return { moved: n !== first, ms: Math.round(performance.now() - start), confirmedRoute, anchorRoute: a.observeFor && visibleAnchor() ? location.href : undefined }
}

/** Fresh control observation at the transport boundary, including shadow DOM and the actual focused form. */
export function connectionProbe(L: Lib, a: { ref?: string; x?: number; y?: number }) {
  let el: Element | null
  if (a.ref) el = L.findRef(a.ref)
  else if (a.x !== undefined && a.y !== undefined) {
    el = L.deepHit(a.x, a.y)
    while (el && !el.matches(L.ACT)) el = L.parentOf(el)
  } else {
    el = document.activeElement
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  }
  // `sensitive`, `code`: what the focused field is, for a key that would type into it (the server refuses a
  // character typed a key at a time into a password's, a code's or a card's field: tools/browser.ts keyVerification).
  return el && !['BODY', 'HTML'].includes(el.tagName) ? { ...L.connectionControl(el), sensitive: L.isSecret(el), code: L.isCode(el) } : null
}

/**
 * Where to click a ref: scrolled into view, a point of it that a click really reaches, or what covers it. The center
 * first; when something is over the center (a badge, a sticky bar's edge, a toast), other points of the part of it
 * on screen. `hit` false with `cover`: something else is on top of all of it (a dialog, a cookie banner). `hit` false
 * without `cover`: it has no place a pointer can reach (no box, or out of what the page shows).
 */
export function clickProbe(L: Lib, a: { ref: string }) {
  const el = L.findRef(a.ref) as HTMLElement | null
  if (!el) return null
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior })
  const r = el.getBoundingClientRect()
  const center = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  const points = [center]
  // The part of it on screen, a small grid inside; and each line of an inline element broken in two (the center of
  // the box around a wrapped link is between its lines).
  const left = Math.max(r.left, 0)
  const top = Math.max(r.top, 0)
  const w = Math.min(r.right, innerWidth) - left
  const h = Math.min(r.bottom, innerHeight) - top
  if (w >= 1 && h >= 1) for (const fy of [0.5, 0.25, 0.75]) for (const fx of [0.5, 0.25, 0.75]) points.push({ x: left + w * fx, y: top + h * fy })
  for (const line of [...el.getClientRects()].slice(0, 4)) points.push({ x: line.left + line.width / 2, y: line.top + line.height / 2 })
  // What the browser itself keeps from a pointer or the keys (`disabled`, a disabled fieldset around it), and what the
  // page only says of it (`marked`): that is pressed or typed into all the same, and the result tells the agent so.
  const disabled = !!(el as HTMLButtonElement).disabled || (typeof el.matches === 'function' && (() => { try { return el.matches(':disabled') } catch { return false } })())
  const marked = el.getAttribute('aria-disabled') === 'true' ? 'disabled' : (el as HTMLInputElement).readOnly || el.getAttribute('aria-readonly') === 'true' ? 'readonly' : undefined
  const editable = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable
  const value = editable && !L.isSecret(el) ? ('value' in el ? String((el as HTMLInputElement).value ?? '') : String(el.innerText || el.textContent || '')) : undefined
  const base = { disabled, ...(marked ? { marked } : {}), label: L.describeShort(el), ...(value !== undefined ? { value } : {}) }
  let over: Element | null = null
  for (const p of points) {
    const hit = L.deepHit(p.x, p.y)
    if (L.reaches(el, hit)) return { ...base, x: p.x, y: p.y, hit: true, cover: '', coverKind: 'overlay' as const }
    over ??= hit
  }
  return { ...base, x: center.x, y: center.y, hit: false, cover: over ? L.describeShort(over) : '', coverKind: over ? L.coverKindOf(over) : ('overlay' as const) }
}

/** A trusted press is about to be sent to this frame: note whether one arrives (`clickSeen` asks). */
export function clickWatch(_L: Lib, a: { id: string }) {
  const w = window as any
  const note = (w.__faroPress = { id: a.id, seen: false })
  addEventListener('mousedown', (e) => (note.seen ||= e.isTrusted), { capture: true, once: true })
  return true
}

/** Whether the press `clickWatch` waited for arrived in this document; undefined when it is another document now. */
export function clickSeen(_L: Lib, a: { id: string }) {
  const note = (window as any).__faroPress
  return note?.id === a.id ? !!note.seen : undefined
}

/** The element's own click, not a pointer's: the last resort, for an element no pointer can reach. */
export function jsClick(L: Lib, a: { ref: string; how: 'click' | 'dblclick' | 'contextmenu' }) {
  const el = L.findRef(a.ref) as HTMLElement | null
  if (!el) return false
  el.focus?.()
  if (a.how === 'click') el.click()
  else el.dispatchEvent(new MouseEvent(a.how, { bubbles: true, composed: true }))
  return true
}

/**
 * Focuses a field for typing (selecting what it holds unless appending). «focused» only when typed keys would really
 * reach it: in a frame, only if that frame has the page's focus (else trusted typing would land in another frame).
 */
/** A field where Enter makes a new line (a textarea, or an editable block): her line breaks are typed as Enter there. */
export function multiline(L: Lib, a: { ref: string }) {
  const el = L.findRef(a.ref) as HTMLElement | null
  return !!el && (el.tagName === 'TEXTAREA' || el.isContentEditable)
}

export function typePrep(L: Lib, a: { ref: string; append: boolean; main: boolean }) {
  const el = L.findRef(a.ref) as HTMLInputElement | null
  if (!el) return 'missing'
  if (el.hasAttribute('data-faro-secret') || L.isPasswordField(el)) return 'secret'
  // Only what the browser itself keeps from the keys; a field the page marks read-only or disabled is typed into.
  if (!!el.disabled || (typeof el.matches === 'function' && (() => { try { return el.matches(':disabled') } catch { return false } })())) return 'disabled'
  el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior })
  el.focus()
  if (!a.append) {
    if (typeof el.select === 'function') {
      try {
        el.select()
      } catch {}
    } else if (el.isContentEditable) {
      const r = document.createRange()
      r.selectNodeContents(el)
      const sel = getSelection()
      sel?.removeAllRanges()
      sel?.addRange(r)
    }
  } else if (el.isContentEditable) {
    const r = document.createRange()
    r.selectNodeContents(el)
    r.collapse(false)
    const sel = getSelection()
    sel?.removeAllRanges()
    sel?.addRange(r)
  } else if ('value' in el && typeof el.setSelectionRange === 'function') {
    try {
      const end = String(el.value ?? '').length
      el.setSelectionRange(end, end)
    } catch {}
  }
  const root = el.getRootNode() as Document | ShadowRoot
  const active = root.activeElement
  const focused = active === el || (!!active && el.contains(active))
  return focused && (a.main || document.hasFocus()) ? 'focused' : 'unfocused'
}

/**
 * Whether the field now holds the typed text, plus empty/unchanged state for safe controlled retries. When it does
 * not, what it holds instead (`holds`, as much as a reading shows), for the agent to be told; never from a secret's
 * field, nor from one she typed in by hand, which a reading never shows either (outline).
 */
export function typedCheck(L: Lib, a: { ref: string; text: string; before?: string; append?: boolean }) {
  const el = L.findRef(a.ref) as HTMLInputElement | null
  if (!el) return { ok: false, empty: true, unchanged: false }
  const v = 'value' in el ? String((el as HTMLInputElement).value ?? '') : String((el as HTMLElement).innerText || (el as HTMLElement).textContent || '')
  const inputType = el.tagName === 'INPUT' ? (el.getAttribute('type') || el.type || '').toLowerCase() : undefined
  const clean = (x: unknown) =>
    String(x ?? '')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/[\s\u00a0]+/g, ' ')
      .trim()
  const empty = clean(v) === ''
  const unchanged = a.before !== undefined && clean(v) === clean(a.before)
  const expected = a.append && a.before ? `${a.before}${a.text}` : a.text
  const ok = a.append
    ? !(unchanged && clean(a.text) !== '') && (L.typedMatches(v, expected, inputType) || L.typedMatches(v, a.text, inputType))
    : L.typedMatches(v, a.text, inputType)
  const unsaid = (() => {
    try {
      return L.isSecret(el) || el.hasAttribute('data-faro-person') || !!el.closest?.('[data-faro-person]') || !!el.querySelector?.('[data-faro-person]')
    } catch {
      return true
    }
  })()
  return { ok, empty, unchanged, ...(ok || unsaid ? {} : { holds: clean(v).slice(0, 60) }) }
}

/** Sets the field's value the way React/Vue/contenteditable frameworks notice. */
export function setValue(L: Lib, a: { ref: string; text: string; append: boolean }) {
  const el = L.findRef(a.ref) as any
  if (!el) return 'missing'
  el.focus?.()
  const prev = 'value' in el ? String(el.value ?? '') : String((el as HTMLElement).innerText || el.textContent || '')
  const next = a.append ? prev + a.text : a.text
  if ('value' in el) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    const tracker = el._valueTracker
    if (setter) setter.call(el, next)
    else el.value = next
    if (tracker && typeof tracker.setValue === 'function') tracker.setValue(prev === next ? '' : prev)
    const inputType = next === '' ? 'deleteContentBackward' : 'insertText'
    el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, data: a.text, inputType }))
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: a.text, inputType }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  } else if (el.isContentEditable) {
    const sel = getSelection()
    if (sel) {
      const r = document.createRange()
      r.selectNodeContents(el)
      if (a.append) r.collapse(false)
      sel.removeAllRanges()
      sel.addRange(r)
    }
    let inserted = false
    try {
      inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, a.text)
    } catch {}
    if (!inserted || !L.typedMatches(String((el as HTMLElement).innerText || el.textContent || ''), next)) {
      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, data: a.text, inputType: 'insertText' }))
      ;(el as HTMLElement).textContent = next
      ;(el as HTMLElement).dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: a.text, inputType: 'insertText' }))
    }
  } else {
    ;(el as HTMLElement).textContent = next
    ;(el as HTMLElement).dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: a.text, inputType: 'insertText' }))
  }
  return 'ok'
}

/**
 * Writes a secret into its field the way frameworks notice (the native setter, then input and change), marked so that
 * it is never read back. A one-time code written a character to a box goes whole into its first box: each of its
 * characters is written into the next box, as typing it does on a page that moves on by itself. «boxes»: it has more
 * characters than there are boxes from that one on. Runs in the field's own frame (agent-browser.ts `fill`).
 */
export function writeSecret(L: Lib, a: { ref: string; value: string }) {
  const el = L.findRef(a.ref, true) as HTMLInputElement | null
  if (!el || !('value' in el)) return 'missing'
  const write = (field: HTMLInputElement, text: string, typed: boolean) => {
    field.focus()
    const prev = String(field.value ?? '')
    const tracker = (field as any)._valueTracker
    Object.getOwnPropertyDescriptor(field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(field, text)
    if (tracker && typeof tracker.setValue === 'function') tracker.setValue(prev === text ? '' : prev)
    field.setAttribute('data-faro-secret', '1')
    field.dispatchEvent(typed ? new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }) : new Event('input', { bubbles: true }))
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const chars = [...a.value]
  const boxes = L.codeBoxes(el)
  const rest = boxes.slice(boxes.indexOf(el))
  if (chars.length > 1 && rest.length > 1) {
    if (chars.length > rest.length) return 'boxes'
    chars.forEach((c, i) => write(rest[i]!, c, true))
    rest[chars.length - 1]!.dispatchEvent(new Event('blur', { bubbles: true }))
  } else {
    write(el, a.value, false)
    el.dispatchEvent(new Event('blur', { bubbles: true }))
  }
  return 'ok'
}

/**
 * Scrolls like a wheel over the page: the box around a ref (a list, a chat), else the page; and when the page itself
 * does not scroll (mail and chat apps scroll a panel inside), the panel under the middle of the screen, or the
 * biggest one in view. Says whether anything moved.
 */
export function scrollPage(L: Lib, a: { ref?: string; horizontal: boolean; amount: number }) {
  const can = (x: Element) => {
    const s = getComputedStyle(x)
    return a.horizontal ? x.scrollWidth > x.clientWidth + 2 && /(auto|scroll|overlay)/.test(s.overflowX) : x.scrollHeight > x.clientHeight + 2 && /(auto|scroll|overlay)/.test(s.overflowY)
  }
  const doc = (document.scrollingElement || document.documentElement) as Element
  const pos = (t: Element) => (a.horizontal ? t.scrollLeft : t.scrollTop)
  const move = (t: Element) => {
    const before = pos(t)
    const size = t === doc ? (a.horizontal ? innerWidth : innerHeight) : a.horizontal ? t.clientWidth : t.clientHeight
    t.scrollBy({ [a.horizontal ? 'left' : 'top']: a.amount * size * 0.85, behavior: 'instant' as ScrollBehavior })
    return pos(t) !== before
  }
  const boxAround = (start: Element | null) => {
    let box = start
    while (box && box !== document.body && box !== document.documentElement && !can(box)) box = L.parentOf(box)
    return box && box !== document.body && box !== document.documentElement ? box : null
  }
  if (a.ref) {
    const el = L.findRef(a.ref)
    if (!el) return { missing: true, moved: false }
    const box = boxAround(el)
    if (box && move(box)) return { moved: true, panel: true }
  }
  if (move(doc)) return { moved: true, panel: false }
  const center = boxAround(L.deepHit(innerWidth / 2, innerHeight / 2))
  if (center && move(center)) return { moved: true, panel: true }
  const area = (x: Element) => {
    const r = x.getBoundingClientRect()
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0))
  }
  const panels = [...document.querySelectorAll('*')]
    .filter((x) => (a.horizontal ? x.scrollWidth > x.clientWidth + 20 : x.scrollHeight > x.clientHeight + 20) && can(x))
    .map((x) => ({ x, area: area(x) }))
    .filter((p) => p.area > 0)
    .sort((p, q) => q.area - p.area)
  for (const p of panels.slice(0, 3)) if (move(p.x)) return { moved: true, panel: true }
  return { moved: false }
}

/** Whether `text` shows in this frame now (case and spacing aside): what browser_wait polls. */
export function textShown(L: Lib, a: { text: string }) {
  const want = L.norm(a.text).toLowerCase()
  return !!want && L.norm(document.body?.innerText || '').toLowerCase().includes(want)
}

/** A text block found by browser_find is given whole up to this many characters; a longer one, this much of it around the match. */
export const FIND_BLOCK = 300

/**
 * browser_find: where `text` is in this frame, the whole page and not only what a reading fits (docs/auditoria-ui/05
 * M10). Elements one can act on come with a ref (numbered after the ones already used, as a reading would); text
 * blocks come whole (up to FIND_BLOCK characters) with a ref of their own, so the agent can act on what it found
 * without reading the page again. The first match is scrolled into view.
 */
export function findText(L: Lib, a: { text: string; prefix: string; base: number; max: number; scroll: boolean; block: number }) {
  const w = window as any
  const want = L.norm(a.text).toLowerCase()
  if (!want) return { lines: [], n: 0, total: 0 }
  let n = Math.max(Number(w.__faroRefN) || 0, a.base)
  const fps = L.fps()
  const lines: string[] = []
  const used = new Set<Element>()
  let total = 0
  let first: Element | null = null
  const q = (t: unknown) => '"' + L.norm(t).slice(0, 90).replace(/"/g, "'") + '"'
  const refOf = (el: Element) => {
    let ref = el.getAttribute('data-faro-ref')
    if (!ref) {
      ref = a.prefix + 'e' + ++n
      el.setAttribute('data-faro-ref', ref)
      fps[ref] = L.fpOf(el)
      L.cores()[ref] = L.coreOf(el)
    }
    return ref
  }
  // Elements first: their name has the text.
  for (const el of L.deepAll(L.ACT + ',label', 8000)) {
    const stand = el.tagName === 'LABEL' ? L.standIn(el) : null
    if (el.tagName === 'LABEL' && !stand) continue
    if (!stand && !L.isVisible(el)) continue
    const name = L.norm(L.nameOf(el))
    if (!name.toLowerCase().includes(want)) continue
    total++
    if (lines.length >= a.max) continue
    used.add(el)
    first ??= el
    lines.push('[' + refOf(el) + '] ' + L.roleOf(stand ?? el) + ' ' + q(name))
  }
  // Then text blocks that are not those elements: the block itself, with a ref.
  const BLOCKS = 'p,li,td,th,h1,h2,h3,h4,h5,h6,dd,dt,label,figcaption,blockquote,div'
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT)
  const seen = new Set<Element>()
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const p = t.parentElement
    // What she typed by hand in a rich text field is hers until she gives the window back: not quoted (outline says it the same way).
    if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) || seen.has(p) || p.closest(L.HERS)) continue
    const block = (p.closest(BLOCKS) ?? p) as HTMLElement
    if (seen.has(block)) continue
    const text = L.textOf(block) || L.norm(t.nodeValue)
    const at = text.toLowerCase().indexOf(want)
    if (at < 0 || [...used].some((u) => u.contains(block) || block.contains(u))) continue
    seen.add(block)
    seen.add(p)
    // The innermost block that says it: the wrapper around that paragraph is not a second place where it is said.
    if ([...block.querySelectorAll(BLOCKS)].some((inner) => !inner.closest(L.HERS) && L.textOf(inner as HTMLElement).toLowerCase().includes(want))) continue
    const r = block.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) continue
    total++
    if (lines.length >= a.max) continue
    first ??= block
    // The ref is of the smallest element that holds the match; the words are its whole block's.
    const own = L.textOf(p).toLowerCase().includes(want) ? p : block
    // All of it when it fits; else as much as fits, with the match inside.
    const from = text.length <= a.block ? 0 : Math.max(0, Math.min(at - Math.floor((a.block - want.length) / 3), text.length - a.block))
    const near = (from ? '…' : '') + text.slice(from, from + a.block) + (from + a.block < text.length ? '…' : '')
    lines.push('[' + refOf(own) + '] ' + 'texto: «' + near + '»')
  }
  w.__faroRefN = n
  if (a.scroll && first) (first as HTMLElement).scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior })
  return { lines, n, total }
}

/** Whether the page is still: DOM untouched for a while, and the document parsed. */
export function quietProbe(L: Lib) {
  return L.quiet()
}

/** Whether the page shows nothing yet (an app's empty shell while its scripts load). */
export function looksEmpty(lines: OutlineLine[], text: string): boolean {
  return lines.length === 0 && text.replace(/\s+/g, ' ').trim().length < 300
}

// ── Keys ──

const PUNCT = new Set([...'/\\.,;:\'"`~!@#$%^&*()-_=[]{}|<>?'])

/** "Control+Shift+A", "Meta+Enter", "PageDown", "/" → a key and its modifiers for sendInputEvent. */
export function parseKeyCombo(input: string): { key: string; modifiers: ('shift' | 'control' | 'alt' | 'meta')[] } {
  const raw = String(input ?? '').trim()
  // «+» itself: alone or as the last key of a combination («Control++»).
  const plus = raw === '+' || raw.endsWith('++')
  const parts = (plus ? raw.slice(0, -1) : raw).split('+').map((p) => p.trim()).filter(Boolean)
  const MOD: Record<string, 'shift' | 'control' | 'alt' | 'meta'> = { shift: 'shift', ctrl: 'control', control: 'control', alt: 'alt', option: 'alt', meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta' }
  const key = plus ? 'Plus' : (parts.pop() ?? '')
  const modifiers = parts.map((p) => {
    const m = MOD[p.toLowerCase()]
    if (!m) throw new Error(`Modificador desconocido: ${p}. Usa Shift, Control, Alt o Meta.`)
    return m
  })
  const ALIAS: Record<string, string> = { return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown', page_up: 'PageUp', page_down: 'PageDown', space: 'Space', spacebar: 'Space', ' ': 'Space', plus: 'Plus' }
  const k = ALIAS[key.toLowerCase()] ?? key
  if (!/^[A-Za-z0-9]{1,12}$/.test(k) && !PUNCT.has(k)) throw new Error(`Tecla inválida: «${String(input ?? '').slice(0, 20)}». Usa una tecla (Enter, Tab, Escape, ArrowDown, PageDown, una letra, un número o un signo como /) o una combinación como Control+A.`)
  return { key: k, modifiers }
}

/** The character a key types (for the `char` event), or '' when it types none. */
export function keyChar(key: string, shift: boolean): string {
  if (key === 'Plus') return '+'
  if (key === 'Space') return ' '
  if (key.length !== 1) return ''
  return shift ? key.toUpperCase() : key
}
