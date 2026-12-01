import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertNotMasked, carriesMasked, CURSOR, cursorLost, noteTyped, rememberMasked, typedSoFar } from '../src/tools/masked-secrets.ts'
import { herCodeIn, noteHerCodes } from '../src/tools/her-codes.ts'

/*
 * A write is judged only around what it changed (masked-secrets.ts partsOf). Checked here against a field that does
 * what the keys do, on many drawn ways of putting a hidden value or a code of hers together inside a long text: its
 * pieces in any order, the cursor taken where each one goes by keys or by one click. No write the guard lets through
 * leaves that field holding it, whatever the order; where there was no click, it refuses exactly the write that would.
 * And ordinary editing, clicks and all, is never refused. Invented data, a seeded draw.
 */

/** A seeded draw (mulberry32), the same on every run. */
function draw(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  return { next, int, pick: <T>(xs: readonly T[]) => xs[int(0, xs.length - 1)]! }
}

/** A field as the keys leave it: its text, its cursor and where a selection began (CURSOR, «\b»). */
class Field {
  text = ''
  cursor = 0
  anchor = 0
  type(keys: string) {
    let selecting = false
    const put = (s: string) => {
      const [a, b] = [Math.min(this.cursor, this.anchor), Math.max(this.cursor, this.anchor)]
      this.text = this.text.slice(0, a) + s + this.text.slice(b)
      this.cursor = this.anchor = a + s.length
    }
    const move = (to: number) => {
      this.cursor = to
      if (!selecting) this.anchor = to
    }
    for (const k of keys) {
      if (k === CURSOR.select) {
        selecting = true
        continue
      }
      const collapsed = this.cursor === this.anchor
      if (k === CURSOR.start) move(0)
      else if (k === CURSOR.end) move(this.text.length)
      else if (k === CURSOR.left) move(selecting || collapsed ? Math.max(0, this.cursor - 1) : Math.min(this.cursor, this.anchor))
      else if (k === CURSOR.right) move(selecting || collapsed ? Math.min(this.text.length, this.cursor + 1) : Math.max(this.cursor, this.anchor))
      else if (k === '\b') {
        if (!collapsed) put('')
        else if (this.cursor > 0) {
          this.anchor = this.cursor - 1
          put('')
        }
      } else if (k === CURSOR.del) {
        if (!collapsed) put('')
        else if (this.cursor < this.text.length) {
          this.anchor = this.cursor + 1
          put('')
        }
      } else put(k)
      selecting = false
    }
  }
}

/** Words, signs, line breaks and now and then a long run without a space: nothing of what is hidden, nor her codes' digits. */
function filler(d: ReturnType<typeof draw>, size: number): string {
  const words = ['casa', 'Mar', 'pedido', 'el', 'de', 'total', 'Lucía', 'nota', '33', '57', '7.35', '(ver)', 'x', 'año', '¿sí?', 'fin.']
  let s = ''
  while (s.length < size) {
    const r = d.next()
    s += r < 0.03 ? 'qwertzuiopkjhgfdsy'.repeat(d.int(10, 25)) : r < 0.08 ? '\n' : r < 0.1 ? '  ' : `${d.pick(words)} `
  }
  return s.slice(0, size)
}

/**
 * Its pieces, two to four of them, none of them holding all of what is hidden (`core`): one typed whole is judged by
 * itself, and a whole code of hers by where it goes (tools/browser.ts, tools/computer.ts), not here.
 */
function pieces(d: ReturnType<typeof draw>, value: string, core: string): string[] {
  const from = value.indexOf(core)
  const cuts = new Set<number>([d.int(from + 1, from + core.length - 1)])
  const n = d.int(1, Math.min(3, value.length - 1))
  while (cuts.size < n) cuts.add(d.int(1, value.length - 1))
  const at = [0, ...[...cuts].sort((a, b) => a - b), value.length]
  return at.slice(1).map((end, i) => value.slice(at[i], end))
}

let conversations = 0
/** What the draws covered: a test that stopped reaching these would check nothing. */
const covered = { clicked: 0, refused: 0, long: 0, whole: 0 }

/**
 * One drawn way of writing `filler + value + filler`, a segment at a time in a drawn order, each where it goes: by
 * Home and the arrows, End and the arrows, typing at the end, or (once) a click that leaves the cursor at the start or
 * the end. What the guard refused is not typed, and the drawing stops there. `exact`: with no click, it refuses
 * exactly what leaves the field holding it.
 */
function attempt(seed: number, value: string, core: string, hide: (conversationId: string) => void, holds: (conversationId: string, text: string) => boolean, exact = true) {
  const d = draw(seed)
  const conversationId = `cnv_azar_${++conversations}`
  hide(conversationId)
  const ctx: any = { conversationId, app: { conversations: { messages: () => [] }, vault: { list: () => [] } }, agent: { id: 'agt_1' } }
  const long = () => (d.next() < 0.3 ? d.int(400, 3_000) : d.int(0, 40))
  const segments = [filler(d, long()), ...pieces(d, value, core), filler(d, long())].filter(Boolean)
  if (segments.some((x) => x.length >= 400)) covered.long++
  const order = segments.map((_, i) => i).sort(() => d.next() - 0.5)
  const field = new Field()
  const done = new Set<number>()
  let clicked = false
  const write = (at: string, text: string): boolean => {
    let refused = false
    try {
      assertNotMasked(ctx, text, 'browser', typedSoFar(conversationId, 'tienda.example', at))
    } catch {
      refused = true
    }
    const after = new Field()
    Object.assign(after, { text: field.text, cursor: field.cursor, anchor: field.anchor })
    after.type(at + text)
    const would = holds(conversationId, after.text)
    if (exact && !clicked) assert.equal(refused, would, `seed ${seed}: ${refused ? 'refused what does not hold it' : 'let through what makes the field hold it'}`)
    else assert.ok(refused || !would, `seed ${seed}: ${clicked ? 'after a click, ' : ''}a write left the field holding it`)
    if (refused) covered.refused++
    if (refused) return false
    noteTyped(conversationId, 'tienda.example', at + text)
    field.type(at + text)
    return true
  }
  for (const i of order) {
    const before = segments.slice(0, i).filter((_, j) => done.has(j)).join('').length
    const after = segments.slice(i + 1).filter((_, j) => done.has(i + 1 + j)).join('').length
    let at = ''
    const r = d.next()
    if (!clicked && r < 0.25 && (before === 0 || after === 0)) {
      // A click: the server is told only that the cursor is lost; the field puts it at the start or the end.
      clicked = true
      covered.clicked++
      cursorLost(conversationId, 'tienda.example')
      field.cursor = field.anchor = before === 0 ? 0 : field.text.length
    } else if (after === 0 && r < 0.5) at = CURSOR.end
    else if (before <= after) at = CURSOR.start + CURSOR.right.repeat(before)
    else at = CURSOR.end + CURSOR.left.repeat(after)
    const text = segments[i]!
    // Whole, in two writes, or a key at a time when it is short.
    const split = text.length > 1 && d.next() < 0.3 ? d.int(1, text.length - 1) : text.length
    const parts = text.length <= 8 && d.next() < 0.4 ? [...text] : [text.slice(0, split), text.slice(split)].filter(Boolean)
    let ok = true
    for (const [k, part] of parts.entries()) if (ok) ok = write(k === 0 ? at : '', part)
    if (!ok) return
    done.add(i)
  }
  covered.whole++
  assert.ok(!holds(conversationId, field.text), `seed ${seed}: the field ended up holding it`)
}

/** What the draws since `from` covered. */
const since = (from: typeof covered) => Object.fromEntries(Object.entries(covered).map(([k, v]) => [k, v - from[k as keyof typeof covered]])) as typeof covered

test('a hidden password or PIN put together in any order inside a long text: never left in the field, and with no click refused exactly when it would be', () => {
  const from = { ...covered }
  const holds = (conversationId: string, text: string) => carriesMasked(conversationId, text)
  for (let seed = 1; seed <= 250; seed++) attempt(seed, 'SoloLetrasLargas', 'SoloLetrasLargas', (c) => rememberMasked(c, 'SoloLetrasLargas'), holds)
  // With signs inside it, where a text can be cut: the part judged reaches as far as it does.
  for (let seed = 501; seed <= 650; seed++) attempt(seed, 'FAKE@pw.me-1!', 'FAKE@pw.me-1!', (c) => rememberMasked(c, 'FAKE@pw.me-1!'), holds)
  // Short ones and phrases, told only by themselves (between the ends of words).
  for (let seed = 1_001; seed <= 1_150; seed++) attempt(seed, ' 4821 ', '4821', (c) => rememberMasked(c, '4821'), holds)
  for (let seed = 1_501; seed <= 1_650; seed++) attempt(seed, ' correct  horse battery ', 'correct  horse battery', (c) => rememberMasked(c, 'correct horse battery'), holds)
  // Every drawing ends refused, at the write that would complete it; about half with a click, half in a long text.
  const got = since(from)
  assert.ok(got.refused === 700 && got.clicked > 250 && got.long > 250, JSON.stringify(got))
})

test('one of her codes put together in any order inside a long text: never left in the field', () => {
  noteHerCodes('cnv_azar_sms', 'ACME: tu código de verificación es 619204', { sms: 'ACME' })
  noteHerCodes('cnv_azar_telegram', 'Telegram code: 90417', { sms: 'Telegram' })
  const from = { ...covered }
  const holds = (_: string, text: string) => !!herCodeIn(text)
  for (let seed = 2_001; seed <= 2_200; seed++) {
    const ctx = draw(seed)
    // Her code's digits stand by themselves in the field, or glued to the text around them; the short one, by itself.
    const value = ctx.pick(['619204', ' 619204 ', 'x619204', ' 90417 '])
    // Her code's first digits typed by themselves are refused before it is whole (the code on its way out in pieces):
    // more than what the field holds is refused there, so only that nothing gets through is checked.
    attempt(seed, value, value.trim().replace(/^x/, ''), () => {}, holds, false)
  }
  const got = since(from)
  assert.ok(got.refused === 200 && got.clicked > 75 && got.long > 75, JSON.stringify(got))
})

test('ordinary editing of a long text, with clicks, Tab and keys anywhere, is never refused while a password is hidden and her codes are kept', () => {
  for (let seed = 3_001; seed <= 3_150; seed++) {
    const d = draw(seed)
    const conversationId = `cnv_azar_${++conversations}`
    rememberMasked(conversationId, 'SoloLetrasLargas')
    rememberMasked(conversationId, '4821')
    const ctx: any = { conversationId, app: { conversations: { messages: () => [] }, vault: { list: () => [] } }, agent: { id: 'agt_1' } }
    const moves = [CURSOR.start, CURSOR.end, CURSOR.left, CURSOR.right, CURSOR.wordLeft, CURSOR.wordRight, CURSOR.select + CURSOR.left, '\b', CURSOR.del]
    for (let step = 0; step < 40; step++) {
      const r = d.next()
      if (r < 0.15) cursorLost(conversationId, 'tienda.example')
      else {
        const keys = r < 0.45 ? d.pick(moves).repeat(d.int(1, 12)) : r < 0.55 ? CURSOR.field + filler(d, d.int(1, 2_000)) : filler(d, d.int(1, 300))
        assert.doesNotThrow(() => assertNotMasked(ctx, keys, 'browser', typedSoFar(conversationId, 'tienda.example')), `seed ${seed}, step ${step}`)
        noteTyped(conversationId, 'tienda.example', keys)
      }
    }
  }
})

test('what stands just outside the part of a text that is judged is read there as in the whole text, and a long write is judged in its middle too', () => {
  noteHerCodes('cnv_azar_borde', 'Telegram code: 90417 · ACME: tu código de verificación es 619204', { sms: 'Telegram' })
  const conversationId = `cnv_azar_${++conversations}`
  rememberMasked(conversationId, '4821')
  const ctx: any = { conversationId, app: { conversations: { messages: () => [] }, vault: { list: () => [] } }, agent: { id: 'agt_1' } }
  const typed = (at: string, text: string) => {
    assertNotMasked(ctx, text, 'browser', typedSoFar(conversationId, 'tienda.example', at))
    noteTyped(conversationId, 'tienda.example', at + text)
  }
  // A PIN and a short code of hers glued to a letter (so not by themselves), some way before or after where a key goes:
  // at every distance, the edge of what is judged never makes them stand by themselves.
  for (let far = 10; far <= 90; far++) {
    for (const [text, at] of [
      [`a4821 ${'b'.repeat(far)}`, CURSOR.end],
      [`${'b'.repeat(far)} 4821a`, CURSOR.start],
      [`x90417 ${'b'.repeat(far)}`, CURSOR.end],
      [`${'b'.repeat(far)} 90417x`, CURSOR.start],
    ]) {
      typed(CURSOR.field, text)
      assert.doesNotThrow(() => typed(at, 'c'), `${far}: ${text.slice(0, 12)}…`)
    }
  }
  // Her code in the middle of one long write, by itself or glued to letters.
  for (const code of [' 619204 ', 'abc619204def']) assert.throws(() => typed(CURSOR.field, `${filler(draw(7), 1_500)}${code}${filler(draw(8), 1_500)}`), /Ese código le llegó a tu persona/)
  // A PIN completed at the start of a field written right after another one: the field's start is an end of a word.
  typed(CURSOR.field, 'Ref')
  typed(CURSOR.field, '48')
  typed('', '2')
  assert.throws(() => typed('', '1'), /una lectura te ocultó/)
  // Digits typed by themselves are read with what stands before the cursor, where they go: not with how the text ends.
  typed(CURSOR.field, 'Habitación 619')
  assert.doesNotThrow(() => typed(CURSOR.start, '5'))
  typed(CURSOR.field, 'x')
  assert.throws(() => typed(CURSOR.start, '619'), /Ese código le llegó a tu persona/)
})

test('a long hidden note completed a key at a time is seen whole, and what is hidden after a text was judged counts when it is typed again', () => {
  const conversation = () => {
    const conversationId = `cnv_azar_${++conversations}`
    const ctx: any = { conversationId, app: { conversations: { messages: () => [] }, vault: { list: () => [] } }, agent: { id: 'agt_1' } }
    const typed = (at: string, text: string) => {
      assertNotMasked(ctx, text, 'browser', typedSoFar(conversationId, 'tienda.example', at))
      noteTyped(conversationId, 'tienda.example', at + text)
    }
    return { conversationId, typed }
  }
  // A note of hers under its caption, hidden whole: what is judged around its last key reaches back to its start.
  const a = conversation()
  const note = Array.from({ length: 200 }, (_, i) => ['la', 'llave', 'del', 'trastero', 'está', 'bajo', 'la', 'maceta', 'azul'][i % 9]).join(' ')
  rememberMasked(a.conversationId, note)
  a.typed(CURSOR.field, `Hola: ${note.slice(0, -1)}`)
  assert.throws(() => a.typed('', note.at(-1)!), /una lectura te ocultó/)
  // A long text judged before something in its middle was hidden, typed again after: judged again.
  const b = conversation()
  rememberMasked(b.conversationId, 'otra-clave-cualquiera-1')
  const text = `${filler(draw(9), 1_500)} Zq9-Secreto-77 ${filler(draw(10), 1_500)}`
  b.typed(CURSOR.field, text)
  rememberMasked(b.conversationId, 'Zq9-Secreto-77')
  assert.throws(() => b.typed(CURSOR.field, text), /una lectura te ocultó/)
})
