import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { addPointed, chipWords, pointedFrom, quoteOf, refsFrom, selectionTarget, type Zone } from '../src/components/chat/refs.ts'
import { EMPTY_PICKS, PICK_MAX, pickedIn, reducePicks, type Pick } from '../src/chat/picks.ts'

/*
 * Picking, selecting and pointing (docs/visual/diseno-articulos.md §1.3–§1.7 and §5.2): what she selected becomes a
 * clean quote, only a selection inside one pointable place counts, what she picked becomes references without
 * repeats, at most eight cards are picked and ten references sent, and the chips say what they point to.
 */

const pick = (ref: number, message = 'msg_a'): Pick => ({ message, ref, url: `https://d.example/${ref}`, site: 'd.example', title: `Artículo ${ref}` })

test('words she selected become one clean line, cut by a word at 600 characters with «…»', () => {
  assert.equal(quoteOf('  la linterna\n\n se   apagó\t en 1981  '), 'la linterna se apagó en 1981')
  // Marks that reorder text, invisible ones and control characters are spaces, as the Mac reads them.
  assert.equal(quoteOf('a\u202Eb\u200Bc\u0007d'), 'a b c d')
  assert.equal(quoteOf('   '), undefined)
  const long = quoteOf(`${'palabra '.repeat(120)}fin`)!
  assert.ok(long.length <= 600, String(long.length))
  assert.ok(long.endsWith('…'))
  assert.doesNotMatch(long, /palab…$/, 'cut by a word')
})

test('only a selection that stays inside one answer of Faro’s, or one reader, points to something', () => {
  const answer: Zone = { node: {}, kind: 'answer', message: 'msg_ans' }
  const other: Zone = { node: {}, kind: 'answer', message: 'msg_other' }
  const page: Zone = { node: {}, kind: 'page', message: 'msg_vis', ref: '2' }
  assert.deepEqual(selectionTarget(answer, answer), { kind: 'answer', message: 'msg_ans' })
  assert.deepEqual(selectionTarget(page, page), { kind: 'page', message: 'msg_vis', ref: 2 })
  assert.equal(selectionTarget(answer, other), undefined, 'across two answers')
  assert.equal(selectionTarget(answer, null), undefined, 'out of its place')
  assert.equal(selectionTarget(null, null), undefined)
  assert.equal(selectionTarget({ node: answer.node, kind: 'answer' }, { node: answer.node, kind: 'answer' }), undefined, 'an answer still being written has no message yet')
  const badRef = { node: {}, kind: 'page' as const, message: 'msg_vis', ref: '64' }
  assert.equal(selectionTarget(badRef, badRef), undefined)
  // What it becomes: the reference the Mac resolves and the chip she sees.
  assert.deepEqual(pointedFrom({ kind: 'answer', message: 'msg_ans' }, 'la fecha exacta'), { out: { kind: 'answer', message: 'msg_ans', quote: 'la fecha exacta' }, shown: { kind: 'answer', message: 'msg_ans', quote: 'la fecha exacta' } })
  assert.deepEqual(pointedFrom({ kind: 'page', message: 'msg_vis', ref: 2 }, 'un pasaje', { url: 'https://d.example/2', site: 'd.example', title: 'Dos' }).out, { kind: 'page', message: 'msg_vis', ref: 2, quote: 'un pasaje' })
})

test('picked cards become references, never twice, and at most ten go with a message', () => {
  const out = refsFrom([pick(0), pick(1), pick(0)])
  assert.deepEqual(out.map((p) => p.out), [
    { kind: 'card', message: 'msg_a', ref: 0 },
    { kind: 'card', message: 'msg_a', ref: 1 },
  ])
  assert.deepEqual(out[0]!.shown, { kind: 'card', message: 'msg_a', ref: 0, url: 'https://d.example/0', site: 'd.example', title: 'Artículo 0' })
  // The app sends ids and her words only: never a title or an address the Mac would have to believe.
  for (const p of out) assert.deepEqual(Object.keys(p.out).sort(), ['kind', 'message', 'ref'])
  const many = addPointed(refsFrom(Array.from({ length: 8 }, (_, i) => pick(i))), refsFrom([pick(0, 'msg_b'), pick(1, 'msg_b'), pick(2, 'msg_b'), pick(7)]))
  assert.equal(many.length, 10)
  assert.equal(new Set(many.map((p) => JSON.stringify(p.out))).size, 10)
  assert.deepEqual(addPointed([pointedFrom({ kind: 'answer', message: 'm' }, 'x')], [pointedFrom({ kind: 'answer', message: 'm' }, 'x')]).length, 1)
})

test('she picks up to eight cards; a ninth is refused and says so; picking again lets go', () => {
  let s = EMPTY_PICKS
  for (let i = 0; i < PICK_MAX; i++) s = reducePicks(s, { t: 'toggle', pick: pick(i) })
  assert.equal(s.list.length, 8)
  const full = reducePicks(s, { t: 'toggle', pick: pick(8) })
  assert.equal(full.list.length, 8)
  assert.equal(full.refused, s.refused + 1, 'the ninth is a sentence, not a ninth')
  const less = reducePicks(full, { t: 'toggle', pick: pick(3) })
  assert.equal(less.list.length, 7)
  assert.equal(pickedIn(less.list, 'msg_a', 3), false)
  assert.equal(pickedIn(less.list, 'msg_a', 4), true)
  // A stretch adds what is not picked yet, up to the limit; letting go of all is empty.
  const range = reducePicks(EMPTY_PICKS, { t: 'range', picks: [pick(0), pick(1), pick(2)] })
  assert.deepEqual(range.list.map((p) => p.ref), [0, 1, 2])
  assert.deepEqual(reducePicks(range, { t: 'range', picks: [pick(1), pick(5)] }).list.map((p) => p.ref), [0, 1, 2, 5])
  assert.deepEqual(reducePicks(range, { t: 'none' }).list, [])
  // Cards of different visuals of the same conversation can be picked together.
  assert.equal(reducePicks(range, { t: 'toggle', pick: pick(0, 'msg_b') }).list.length, 4)
})

test('a chip says what it points to: a card by its title, words by themselves', () => {
  assert.equal(chipWords({ kind: 'card', message: 'm', ref: 0, title: 'El faro vuelve', site: 'd.example' }), 'El faro vuelve')
  assert.equal(chipWords({ kind: 'card', message: 'm', ref: 0, site: 'd.example' }), 'd.example')
  assert.equal(chipWords({ kind: 'answer', message: 'm', quote: 'la fecha exacta' }), '«la fecha exacta»')
  assert.equal(chipWords({ kind: 'page', message: 'm', ref: 1, quote: 'x'.repeat(200) }).length <= 62, true)
  assert.equal(chipWords({ kind: 'source', message: 'm', url: 'https://bbc.example/n', site: 'bbc.example' }), 'bbc.example')
})

test('what she points to leaves with her message as ids, and her bubble shows its chips', () => {
  const store = readFileSync(new URL('../src/api/store.ts', import.meta.url), 'utf8')
  assert.match(store, /refs: payload\.refs\.map\(\(r\) => r\.out\)/, 'the request carries only the references')
  assert.match(store, /refs: payload\.refs\.map\(\(r\) => r\.shown\)/, 'her bubble draws the chips at once')
  const thread = readFileSync(new URL('../src/chat/Thread.tsx', import.meta.url), 'utf8')
  assert.match(thread, /<RefChips refs=\{m\.refs\}/)
  for (const file of ['Tray.tsx', 'RefChips.tsx', 'Links.tsx']) assert.doesNotMatch(readFileSync(new URL(`../src/chat/${file}`, import.meta.url), 'utf8'), /dangerouslySetInnerHTML|ui\/Icon/, file)
})

test('the tray quotes her words on one cut line', () => {
  // On the iPad and iPhone, selecting a few lines of Faro's answer moved the whole chat to the right, off the screen:
  // the quote (up to 600 characters on one line) was what the chat's only column grew to. The thread putting itself
  // back when a selection nudges it sideways is proved in ui/test/hilo-sin-lado.test.ts.
  const css = readFileSync(new URL('../src/styles/senalado.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(css, /\.tr-quote \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/)
})
