import { createHmac, randomBytes, randomInt } from 'node:crypto'
import { ToolError, type ToolContext } from './types.ts'
import { personGave } from './provenance.ts'
import { CODE_REFUSED, onlySheTypes } from './whole-mac.ts'
import { herCodeIn, herCodeStarts, isCodeOfHers } from './her-codes.ts'

/*
 * What a reading hid from the model (tools/browser.ts, hideVaultSecrets) is remembered for its conversation, so the
 * agent cannot type later a secret it should never have seen, however it got to it (another app, a reading that let
 * it through), whole, a piece at a time, or its pieces out of order with the cursor moved between them. Only keyed
 * digests are kept, and only in memory: nothing of a password is written down, and a restart forgets them (the
 * history the model reads back only ever held the mask).
 */

const KEY = randomBytes(32)
const digest = (s: string) => createHmac('sha256', KEY).update(s).digest('base64')
/** A text as it is compared: its white space as single spaces. */
const plain = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()

/*
 * Beside each digest, a quick keyed hash of the same value. A typed text is looked through at every place a hidden
 * value could stand in it, and a digest at each of those places made a long text slow to judge (a millisecond for
 * every thousand characters): the digest is computed only where the quick hash matches. A polynomial hash of 32 bits
 * with a random odd base, keyed and in memory only, as the digests are; one that matches by chance only costs the
 * digest it saved.
 */
const BASE = (randomInt(2 ** 30) * 2 + 1) | 0
const powers = [1]
const power = (n: number) => {
  while (powers.length <= n) powers.push(Math.imul(powers[powers.length - 1]!, BASE))
  return powers[n]!
}
/** The quick hash of each beginning of `t`: hashIn(h, i, n) is the one of t.slice(i, i + n). */
function prefixHashes(t: string): Int32Array {
  const h = new Int32Array(t.length + 1)
  for (let i = 0; i < t.length; i++) h[i + 1] = (Math.imul(h[i]!, BASE) + t.charCodeAt(i)) | 0
  return h
}
const hashIn = (h: Int32Array, i: number, n: number) => (h[i + n]! - Math.imul(h[i]!, power(n))) | 0
const quick = (s: string) => hashIn(prefixHashes(s), 0, s.length)

/**
 * A hidden value without a space in it of 6+ digits, 8+ characters, or 6+ characters with mixed character classes
 * (digits, symbols or mixed case) is looked for anywhere in a typed text, glued to other characters too. Anything
 * else (a short word, a PIN, a CVV, a phrase) only as itself, between the ends of words: «sol» is not in «solución».
 */
const hasMix = (value: string) => (/\p{L}/u.test(value) && /[\p{N}\p{P}\p{S}]/u.test(value)) || (/\p{Ll}/u.test(value) && /\p{Lu}/u.test(value))
const standsOut = (value: string) => !value.includes(' ') && (/^\d{6,}$/.test(value) || value.length >= 8 || (value.length >= 6 && hasMix(value)))
const WORD = /[\p{L}\p{N}]/u
/** Whether the character at `i` is a letter or a digit (WORD), quickly for the ASCII ones. */
const wordAt = (t: string, i: number) => {
  if (i < 0 || i >= t.length) return false
  const c = t.charCodeAt(i)
  return c < 128 ? (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) : WORD.test(t[i]!)
}
const spaceAt = (t: string, i: number) => {
  const c = t.charCodeAt(i)
  return c < 128 ? c === 32 || (c >= 9 && c <= 13) : /\s/.test(t[i]!)
}

/** The values of one length hidden from a conversation, as quick hashes and as digests. */
interface Kept {
  quick: Set<number>
  digests: Set<string>
}
/** Length of a hidden value → those values. */
type ByLength = Map<number, Kept>
/**
 * What was hidden from a conversation: `anywhere` what is long enough to be told anywhere, `whole` the rest; how
 * long the longest of them is, how far from what a write changes one of them could reach; how many times something
 * was added (what was found in a text before holds until then); and `bits`, one bit for the low 16 bits of each quick
 * hash, for a place none of them can stand at to cost a read (a conversation that read many entries hides values of
 * many lengths, each looked for at every place).
 */
interface Hidden {
  anywhere: ByLength
  whole: ByLength
  longest: number
  added: number
  bits: Uint8Array
}
const masked = new Map<string, Hidden>()
/** Conversation → digests of what the agent itself typed there: its own words, whatever a later reading hides. */
const own = new Map<string, Set<string>>()

/** How long a run of typing stays open: what is typed after this long without a key is not joined to what came before. */
export const TYPING_RUN_MS = 3 * 60_000
/**
 * A run keeps this many characters of a field, the last ones: enough for a long letter, so that a value completed at
 * its start (Home, a click) is still read with what follows it there.
 */
const RUN_MAX = 32_768
/**
 * The keys that move the cursor in what is being typed, as a typed text carries them beside its characters and
 * «\b» (the key that deletes the one before): to its start or its end, a character or a word to either side.
 * `select` before one of them holds the selection (Shift): what is typed next takes its place. `del` deletes the
 * character after. `field`: what is typed next replaces what the field held (a browser_type without append). The
 * field's old text stays in the run, before it, so pieces typed one after another are still read joined; but the
 * cursor never goes back into it, as it is no longer in the field: Home after a replaced field is the start of the new
 * text, where the desktop puts it. `lost`: where the cursor is is no longer known (a click, a focus that moved, Tab).
 * They are characters no text has (Unicode keeps them for uses like this one).
 */
export const CURSOR = { start: '\uFDD0', end: '\uFDD1', left: '\uFDD2', right: '\uFDD3', wordLeft: '\uFDD4', wordRight: '\uFDD5', select: '\uFDD6', del: '\uFDD7', field: '\uFDD8', lost: '\uFDD9' } as const
/** Every key of a typed text that is not a character of it. */
const KEYS = /[\b\uFDD0-\uFDD9]/g
const isKey = (c: number) => c === 8 || (c >= 0xfdd0 && c <= 0xfdd9)

/**
 * A text the agent asked to type, as the characters a field may keep of it. The desktop types each of its characters as
 * itself: a sign of CURSOR or «\b» inside it is no key, and a field may leave out a control character or a sign no
 * text has, keeping what stands on both sides of it joined. Read without them, so pieces kept apart by one only here
 * are read as the field may hold them. Its line breaks are the desktop's (agent-browser.ts typeKeys).
 */
export const asTyped = (text: unknown) =>
  String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\uFDD0-\uFDEF\uFFFE\uFFFF]/g, '')

/**
 * A value a reading hid from the model in this conversation. Not one the agent had typed there itself before. Short
 * ones (a CVV, a 3-digit PIN) and ones of signs alone are kept too, with the values looked for only between the ends
 * of words: the readings hide them only where they stand as a secret's value (under its caption, after its label).
 */
export function rememberMasked(conversationId: string, token: string) {
  const value = plain(token)
  if (!value || typedByAgent(conversationId, value)) return
  const hidden = masked.get(conversationId) ?? { anywhere: new Map(), whole: new Map(), longest: 0, added: 0, bits: new Uint8Array(8_192) }
  masked.set(conversationId, hidden)
  const byLength = standsOut(value) ? hidden.anywhere : hidden.whole
  const kept = byLength.get(value.length) ?? { quick: new Set<number>(), digests: new Set<string>() }
  byLength.set(value.length, kept)
  const q = quick(value)
  kept.quick.add(q)
  hidden.bits[(q & 0xffff) >> 3]! |= 1 << (q & 7)
  kept.digests.add(digest(value))
  hidden.longest = Math.max(hidden.longest, value.length)
  hidden.added++
}

/**
 * Where each value hidden from the conversation stands in `t` (a plain text): what is looked for anywhere, in the runs
 * between its spaces (it has none); the rest, between the ends of words.
 */
function* hiddenIn(hidden: Hidden, t: string): Generator<[number, number]> {
  if (!t) return
  const h = prefixHashes(t)
  const bits = hidden.bits
  // Each length with the power of the base its quick hashes are taken with: the loops below run at every place.
  const lengths = (byLength: ByLength) => [...byLength].map(([n, kept]) => ({ n, kept, power: power(n) }))
  const at = ({ n, kept, power }: { n: number; kept: Kept; power: number }, i: number) => {
    const q = (h[i + n]! - Math.imul(h[i]!, power)) | 0
    return (bits[(q & 0xffff) >> 3]! & (1 << (q & 7))) !== 0 && kept.quick.has(q) && kept.digests.has(digest(t.slice(i, i + n)))
  }
  if (hidden.anywhere.size) {
    const anywhere = lengths(hidden.anywhere)
    let from = 0
    for (let end = 0; end <= t.length; end++) {
      if (end < t.length && t.charCodeAt(end) !== 32) continue
      for (const one of anywhere) for (let i = from; i + one.n <= end; i++) if (at(one, i)) yield [i, i + one.n]
      from = end + 1
    }
  }
  if (hidden.whole.size) {
    const whole = lengths(hidden.whole)
    const word = new Uint8Array(t.length)
    for (let i = 0; i < t.length; i++) word[i] = wordAt(t, i) ? 1 : 0
    const edge = new Uint8Array(t.length + 1)
    for (let i = 0; i <= t.length; i++) edge[i] = i === 0 || i === t.length || !(word[i - 1] && word[i]) ? 1 : 0
    for (let i = 0; i < t.length; i++) {
      if (!edge[i]) continue
      for (const one of whole) if (i + one.n <= t.length && edge[i + one.n] && at(one, i)) yield [i, i + one.n]
    }
  }
}

/** Whether a text carries a value hidden from the model in this conversation. */
export function carriesMasked(conversationId: string, text: unknown): boolean {
  const hidden = masked.get(conversationId)
  return !!hidden && !hiddenIn(hidden, plain(text)).next().done
}

/** The last long text typed that was looked through, and whether it carried something (typedCarries). */
let lastTyped: { conversationId: string; added: number; text: string; carries: boolean } | undefined
/**
 * carriesMasked for what the agent types: a write is judged when it is described, again when it runs, and looked
 * through once more when it is noted (startsOver), the same text each time. A long one is looked through once, until
 * something more is hidden.
 */
function typedCarries(conversationId: string, text: string): boolean {
  const added = masked.get(conversationId)?.added
  if (added === undefined) return false
  if (lastTyped?.conversationId === conversationId && lastTyped.added === added && lastTyped.text === text) return lastTyped.carries
  const carries = carriesMasked(conversationId, text)
  if (text.length >= 512) lastTyped = { conversationId, added, text, carries }
  return carries
}

/**
 * A text that was typed though it carries what is otherwise never typed (hers to have typed though a reading had
 * hidden it; a code of her channels, whole and in its place): what is typed after it is not joined to it. Read
 * without the keys before it (where it goes), which are no text: the same text a judgment of it just looked through.
 */
export function startsOver(conversationId: string, text: string): boolean {
  const typed = text.replace(/^[\b\uFDD0-\uFDD9]+/, '')
  return typedCarries(conversationId, typed) || !!herCodeIn(typed)
}

/** Whether `text` is, word for word, something the agent typed in this conversation (or the part of it a field shows). */
export function typedByAgent(conversationId: string, text: unknown): boolean {
  return !!own.get(conversationId)?.has(digest(plain(text)))
}

/**
 * One way of reading what the agent typed in a row in one place: the text it left, where the cursor is in it, where a
 * selection began (the cursor, when there is none), and `floor`, where the field's text starts after what fields it
 * replaced held. `floors`: whether this reading tells the fields apart (CURSOR.field starts a new one, which Home and
 * the arrows do not leave); without, a replaced field is typed at the end of the run, which they cross as one text,
 * as Faro read it before it told fields apart. Each piece is judged in both: the first sees a value completed at the
 * start of the field it was typed in, the second one whose end the agent typed in one field and its start, after
 * Home, in another it went back to (the floor is the last field's, whichever field the keys go to).
 */
interface Reading {
  text: string
  cursor: number
  anchor: number
  floor: number
  floors: boolean
}
/** What the agent has typed in a row in one place, as its field may now stand (typedSoFar, for assertNotMasked). */
export interface Typed {
  readonly readings: readonly Reading[]
}

/** A reading as keys change it: what they left untouched at its start (`head`) and at its end (`tail`), and whether they changed it. */
interface Played {
  r: Reading
  head: number
  tail: number
  edited: boolean
}
const untouched = (r: Reading): Played => ({ r, head: r.text.length, tail: r.text.length, edited: false })
const fresh = (): Reading[] => [true, false].map((floors) => ({ text: '', cursor: 0, anchor: 0, floor: 0, floors }))

/** Where the word before `at` starts (`step` -1), or the one after it ends (1). */
function wordEdge(text: string, at: number, step: -1 | 1): number {
  let i = at
  const next = () => (step < 0 ? i - 1 : i)
  while (next() >= 0 && next() < text.length && !wordAt(text, next())) i += step
  while (next() >= 0 && next() < text.length && wordAt(text, next())) i += step
  return i
}

/**
 * `keys` typed one after another into what `p` holds: a character goes in where the cursor is, in place of what is
 * selected (a run of them at once, so that a long text costs what it is long); «\b» and `del` delete the selection,
 * or the character before or after; `field` starts a new field after the text so far; the rest of CURSOR move the
 * cursor, never back before where the field starts. A value typed in pieces out of order (its end, Home, its start)
 * is read here as the field has it, and what a replaced field held comes right before it.
 */
function step(p: Played, keys: string): Played {
  const { floors } = p.r
  let { text, cursor, anchor, floor } = p.r
  let { head, tail, edited } = p
  let selecting = false
  const low = () => (floors ? floor : 0)
  const put = (from: number, to: number, s: string) => {
    text = text.slice(0, from) + s + text.slice(to)
    cursor = anchor = from + s.length
    head = Math.min(head, from)
    tail = Math.min(tail, text.length - cursor)
    edited = true
  }
  /** Deletes what is selected, if something is. */
  const selection = () => cursor !== anchor && (put(Math.min(cursor, anchor), Math.max(cursor, anchor), ''), true)
  const move = (to: number) => {
    cursor = to
    if (!selecting) anchor = cursor
  }
  for (let i = 0; i < keys.length; ) {
    if (!isKey(keys.charCodeAt(i))) {
      let j = i + 1
      while (j < keys.length && !isKey(keys.charCodeAt(j))) j++
      put(Math.min(cursor, anchor), Math.max(cursor, anchor), keys.slice(i, j))
      selecting = false
      i = j
      continue
    }
    const key = keys[i++]
    if (key === CURSOR.select) {
      selecting = true
      continue
    }
    if (key === CURSOR.start) move(low())
    else if (key === CURSOR.end) move(text.length)
    // Without Shift, an arrow leaves a selection by its own side.
    else if (key === CURSOR.left) move(selecting || cursor === anchor ? Math.max(low(), cursor - 1) : Math.min(cursor, anchor))
    else if (key === CURSOR.right) move(selecting || cursor === anchor ? Math.min(text.length, cursor + 1) : Math.max(cursor, anchor))
    else if (key === CURSOR.wordLeft) move(Math.max(low(), wordEdge(text, cursor, -1)))
    else if (key === CURSOR.wordRight) move(wordEdge(text, cursor, 1))
    else if (key === CURSOR.field) {
      if (floors) floor = text.length
      cursor = anchor = text.length
    } else if (key === '\b') {
      if (!selection() && cursor > low()) put(cursor - 1, cursor, '')
    } else if (key === CURSOR.del) {
      if (!selection() && cursor < text.length) put(cursor, cursor + 1, '')
    }
    selecting = false
  }
  return { r: { text, cursor, anchor, floor, floors }, head, tail, edited }
}

/** The same reading twice (two ways of reading that agree, or a place that is the cursor's own): once. */
function distinct(list: Played[]): Played[] {
  const out: Played[] = []
  for (const p of list) {
    const same = out.some(({ r }) => r.floors === p.r.floors && r.cursor === p.r.cursor && r.anchor === p.r.anchor && r.floor === p.r.floor && r.text === p.r.text)
    if (!same) out.push(p)
  }
  return out
}

/**
 * A click, a focus that moved or Tab: where the cursor is now is not known. Each way of reading the run goes on from
 * three places: the one the keys left it at, the start of the field and its end (a field that keeps its text to the
 * right, a click before or after what is in it, Tab into a field that keeps its cursor). Three, never every place: a
 * second click places again only the reading the keys followed (the first), and a value built at a place none of
 * them is (the middle of a text, a start left by an earlier click) goes unseen.
 */
function placed(list: Played[]): Played[] {
  const out: Played[] = []
  for (const floors of [true, false]) {
    const first = list.find((p) => p.r.floors === floors)
    if (!first) continue
    const { r } = first
    for (const at of [r.cursor, floors ? r.floor : 0, r.text.length]) out.push({ ...first, r: { ...r, cursor: at, anchor: at } })
  }
  return distinct(out)
}

/** `keys` typed into every reading of `list`, each CURSOR.lost among them placing the cursor anew (placed). */
function play(list: Played[], keys: string): Played[] {
  let out = list
  for (let from = 0; ; ) {
    const lost = keys.indexOf(CURSOR.lost, from)
    const part = lost < 0 ? keys.slice(from) : keys.slice(from, lost)
    if (part) out = out.map((p) => step(p, part))
    if (lost < 0) return out
    out = placed(out)
    from = lost + 1
  }
}

/** A reading as the run keeps it: its last RUN_MAX characters. */
function clip(r: Reading): Reading {
  const over = r.text.length - RUN_MAX
  if (over <= 0) return r
  const at = (i: number) => Math.max(0, i - over)
  return { ...r, text: r.text.slice(over), cursor: at(r.cursor), anchor: at(r.anchor), floor: at(r.floor) }
}

/** Conversation → the readings of what the agent has typed in a row in one place (a page's site), and when its last key was. */
const runs = new Map<string, { where: string; readings: Reading[]; at: number }>()

/** The run of `where`, if its last key there was a moment ago. */
function liveRun(conversationId: string, where: string) {
  const run = runs.get(conversationId)
  return run && run.where === where && Date.now() - run.at <= TYPING_RUN_MS ? run : undefined
}

/**
 * What the agent has typed in a row in `where`, if its last key there was a moment ago; with `pending` after it (the
 * steps of a batch that come before the one being judged, not typed yet): each way its field may stand by now.
 */
export function typedSoFar(conversationId: string, where: string, pending = ''): Typed {
  const run = liveRun(conversationId, where)
  return { readings: distinct(play((run?.readings ?? fresh()).map(untouched), pending)).map((p) => clip(p.r)) }
}

/**
 * Where the cursor is in what the agent is typing in `where` is no longer known (a click there); without `where`, in
 * whatever it is typing (Tab: the key goes to the page or the app being typed in, and asking where that is would cost
 * a question to the page). Nothing to place where nothing is being typed, and a click is no key: the run's time goes on.
 */
export function cursorLost(conversationId: string, where?: string) {
  const run = runs.get(conversationId)
  if (!run || (where !== undefined && run.where !== where) || Date.now() - run.at > TYPING_RUN_MS) return
  run.readings = distinct(play(run.readings.map(untouched), CURSOR.lost)).map((p) => clip(p.r))
}

/**
 * The agent typed `text` in `where` (a field, single keys, a step of a batch; with the keys of CURSOR among its
 * characters): joined to what it typed there just before, so a hidden value typed in pieces is seen whole
 * (assertNotMasked). A text that was hers to have typed though a reading had hidden it starts the run over.
 */
export function noteTyped(conversationId: string, where: string, text: string) {
  if (text && !text.replaceAll(CURSOR.lost, '')) return cursorLost(conversationId, where)
  if (startsOver(conversationId, text)) return void runs.delete(conversationId)
  const run = liveRun(conversationId, where)
  const now = Date.now()
  for (const [id, other] of runs) if (now - other.at > TYPING_RUN_MS) runs.delete(id)
  runs.set(conversationId, { where, readings: distinct(play((run?.readings ?? fresh()).map(untouched), text)).map((p) => clip(p.r)), at: now })
  const words = plain(text.replace(KEYS, ''))
  if (words.length < 2) return
  const mine = own.get(conversationId) ?? new Set<string>()
  own.set(conversationId, mine)
  // A field shows the first sixty characters of what it holds (desktop/src/agent-page.ts outline).
  for (const shown of new Set([words, words.slice(0, 60)])) mine.add(digest(shown))
}

/** Usernames of Cofre logins this agent is authorized to use: vault_accounts gives them openly, whatever a page hid. */
function authorizedUsernames(ctx: ToolContext): string[] {
  try {
    return ctx.app.vault
      .list()
      .filter((i) => i.kind === 'login' && !!i.username && i.agents.includes(ctx.agent.id))
      .map((i) => plain(i.username))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)
  } catch {
    return []
  }
}

/**
 * True when `text` is an authorized Cofre username, or EVERY masked occurrence inside `text` falls strictly inside
 * an exact whole-token occurrence of an authorized Cofre username (bounded by non-alphanumeric edges). Never strips
 * substrings from surrounding tokens, so «Management!2026» or «anaSecret99!» can never bypass detection via «ana».
 */
function onlyAuthorizedUsernames(ctx: ToolContext, text: unknown): boolean {
  const hidden = masked.get(ctx.conversationId)
  if (!hidden) return false
  const names = authorizedUsernames(ctx)
  if (!names.length) return false
  const t = plain(text)
  if (!t) return false
  if (names.includes(t)) return true
  const edge = (i: number) => i <= 0 || i >= t.length || !(wordAt(t, i - 1) && wordAt(t, i))
  const allowedSpans: [number, number][] = []
  for (const name of names) {
    let from = 0
    while (from <= t.length - name.length) {
      const idx = t.indexOf(name, from)
      if (idx < 0) break
      const end = idx + name.length
      if (edge(idx) && edge(end)) allowedSpans.push([idx, end])
      from = idx + 1
    }
  }
  if (!allowedSpans.length) return false
  const covered = (start: number, end: number) => allowedSpans.some(([a, b]) => start >= a && end <= b)
  for (const [start, end] of hiddenIn(hidden, t)) if (!covered(start, end)) return false
  return true
}

/*
 * A write is judged where it changed what the field holds, not over all of it: what it left the same was judged when
 * it was typed. Around the change, as far as a hidden value or one of her codes could reach from it, and on to a
 * place where the text can be cut without changing how a code or the ends of a word are read there: so a long text
 * edited a key at a time costs what the key does.
 */

/** How far from a change one of her codes, written with its signs, can reach. */
const CODE_REACH = 48
/** How far past that a cut that changes nothing is looked for; a text without one is cut there anyway. */
const CUT = 128

/** Where `units` letters away from `i` is, toward the end (`units` > 0) or the start: a run of white space is one, as `plain` reads it. */
function walk(t: string, i: number, units: number): number {
  let j = i
  if (units > 0) {
    for (let n = 0; n < units && j < t.length; n++) {
      if (spaceAt(t, j)) while (j < t.length && spaceAt(t, j)) j++
      else j++
    }
  } else {
    for (let n = 0; n > units && j > 0; n--) {
      j--
      if (spaceAt(t, j)) while (j > 0 && spaceAt(t, j - 1)) j--
    }
  }
  return j
}

/**
 * Whether `t` can be cut before `c` with every code of hers and every end of a word read on each side as in the whole
 * text: not inside a word, nor inside a run of digits that one space, dot, hyphen or underscore joins (her-codes.ts
 * DIGIT_RUN), nor at the hyphen of a code of letters and digits.
 */
function cuttable(t: string, c: number): boolean {
  if (c <= 0 || c >= t.length) return true
  const x = wordAt(t, c - 1)
  const y = wordAt(t, c)
  if (x && y) return false
  const code = (i: number) => (i >= 0 && i < t.length ? t.charCodeAt(i) : -1)
  const digit = (i: number) => code(i) >= 48 && code(i) <= 57
  const joins = (i: number) => [32, 45, 46, 95].includes(code(i))
  if ((digit(c - 1) && joins(c) && digit(c + 1)) || (digit(c - 2) && joins(c - 1) && digit(c))) return false
  return !((x && code(c) === 45 && wordAt(t, c + 1)) || (y && code(c - 1) === 45 && wordAt(t, c - 2)))
}
function cutBefore(t: string, c: number): number {
  for (let k = 0; k <= CUT; k++) if (c - k <= 0 || cuttable(t, c - k)) return Math.max(0, c - k)
  return c - CUT
}
function cutAfter(t: string, c: number): number {
  for (let k = 0; k <= CUT; k++) if (c + k >= t.length || cuttable(t, c + k)) return Math.min(t.length, c + k)
  return c + CUT
}

/**
 * The parts of a played reading a write could have made hold something new: around what it changed, with the field's
 * own start as an end of a word where it falls inside (what is told only by itself, a PIN or a short code, has the
 * field's ends as its own). A long change is judged in three parts, which overlap as far as anything looked for
 * reaches: its two ends, with what is around them, and its middle, the same text in every reading. When the change is
 * `typed` itself, its middle (`inside`) holds no hidden value that `typed` by itself does not: it is cut where the
 * ends of words are the same in both.
 */
function partsOf(p: Played, reach: number, typed: string): { text: string; of: () => string; inside?: boolean }[] {
  const t = p.r.text
  const from = Math.min(p.head, t.length)
  const to = Math.max(from, t.length - p.tail)
  const near = 2 * reach + CUT + 2
  const inner = reach + CUT + 2
  let units = 0
  for (let j = from; j < to && units <= 4 * near; units++) j = walk(t, j, 1)
  const spans: [number, number][] =
    units <= 4 * near
      ? [[cutBefore(t, walk(t, from, -reach)), cutAfter(t, walk(t, to, reach))]]
      : [
          [cutBefore(t, walk(t, from, -reach)), cutAfter(t, walk(t, from, near))],
          [cutBefore(t, walk(t, from, inner)), cutAfter(t, walk(t, to, -inner))],
          [cutBefore(t, walk(t, to, -near)), cutAfter(t, walk(t, to, reach))],
        ]
  const field = p.r.floors ? p.r.floor : 0
  const inside = spans.length === 3 && to - from === typed.length && t.slice(from, to) === typed
  const parts: { text: string; of: () => string; inside?: boolean }[] = []
  for (const [i, [a, b]] of spans.entries()) {
    parts.push({ text: t.slice(a, b), of: () => t, ...(inside && i === 1 ? { inside } : {}) })
    if (field > a && field < b) parts.push({ text: t.slice(field, b), of: () => t.slice(field) })
  }
  return parts
}

/** What stands right before the cursor, without the white space there: in the run, and in the field by itself. */
function beforeCursor(r: Reading): string[] {
  const upTo = (from: number) => {
    let j = r.cursor
    while (j > from && spaceAt(r.text, j - 1)) j--
    return r.text.slice(Math.max(from, j - 32), j)
  }
  return r.floors && r.floor > 0 ? [upTo(0), upTo(r.floor)] : [upTo(0)]
}

/** `f` remembered for the texts it was asked about in one judgment: the same part of several readings is judged once. */
function once<T>(f: (s: string) => T): (s: string) => T {
  const seen = new Map<string, T>()
  return (s) => {
    if (!seen.has(s)) seen.set(s, f(s))
    return seen.get(s)!
  }
}

/**
 * Typing a text that carries a hidden value is refused, never asked: by itself, or joined to what the agent typed
 * just before in the same place (`before`, from typedSoFar: the pieces of a value typed in several calls, or a key at
 * a time, in whatever order the cursor put them; or keys typed into an empty field). Joined in each way its field may
 * stand: fields told apart or not, and, after a click, the cursor where it was, at the start or at the end. What the
 * model has from her is hers to have typed: her own words in this conversation, a user name of her Cofre. On the Mac
 * the way on is to hand her the control, which is then owed (whole-mac.ts). The refusal reads the same whatever was
 * found and however much of it: it says nothing of the value.
 */
export function assertNotMasked(ctx: ToolContext, text: unknown, surface: 'browser' | 'mac', before: Typed | string = '') {
  const typed = String(text ?? '')
  const conversationId = ctx.conversationId
  const start = typeof before === 'string' ? play(fresh().map(untouched), before).map((p) => untouched(p.r)) : before.readings.map(untouched)
  const after = play(start, typed).filter((p) => p.edited)
  const hidden = masked.get(conversationId)
  const parts = after.flatMap((p) => partsOf(p, Math.max(CODE_REACH, hidden?.longest ?? 0), typed))
  // A code sent to her goes whole, and where it lands is judged by its own rule (tools/browser.ts, tools/computer.ts):
  // never inside another text, nor a piece or a key at a time. One she wrote here herself stays hers to have typed.
  if (!isCodeOfHers(typed)) {
    const codeIn = once((s) => herCodeIn(s))
    let given = false
    for (const part of parts) {
      const code = codeIn(part.text)
      if (code && !personGave(ctx, code)) throw new ToolError(CODE_REFUSED.hers(surface === 'mac' ? 'mac_handoff' : 'browser_handoff'))
      given ||= !!code
    }
    // Digits alone, that leave what stands before the cursor ending in how such a code begins: the code on its way out
    // in pieces, stopped before the last of them (a text with words of its own that happens to hold those digits is
    // no piece of it). Told with two linear tests: one pattern for both went back and forth over a long number.
    const keyless = typed.replace(KEYS, '')
    const digits = /\d/.test(keyless) && !/[^\d\s.\-_]/.test(keyless)
    if (!given && digits && !personGave(ctx, typed) && after.some((p) => beforeCursor(p.r).some((s) => herCodeStarts(s)))) throw new ToolError(CODE_REFUSED.hers(surface === 'mac' ? 'mac_handoff' : 'browser_handoff'))
  }
  if (!hidden) return
  const refuse = () => {
    if (surface === 'mac') onlySheTypes(conversationId)
    return new ToolError(
      'Ese texto lleva algo que una lectura te ocultó por ser una contraseña de tu persona: no lo escribes tú, ni entero ni por partes, y no lo busques ni lo copies de otra parte. ' +
        (surface === 'mac'
          ? 'Usa la cuenta del Cofre (mac_set_text con cofre); si no vale ahí, pídele que lo escriba ella: llama a mac_handoff diciéndole qué campo rellenar (se acepta ahora).'
          : 'Usa la cuenta del Cofre (browser_fill_login); si no está ahí, pídele que lo escriba ella con browser_handoff.'),
    )
  }
  if (typedCarries(conversationId, typed)) {
    if (personGave(ctx, text) || onlyAuthorizedUsernames(ctx, text)) return
    throw refuse()
  }
  const carries = once((s) => carriesMasked(conversationId, s))
  for (const part of parts) {
    // Inside what was typed, and that carries nothing by itself (just above).
    if (part.inside || !carries(part.text)) continue
    const field = part.of()
    if (!(personGave(ctx, field) || onlyAuthorizedUsernames(ctx, field))) throw refuse()
  }
}
