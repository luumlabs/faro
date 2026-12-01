import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { hasLearned, left, readLearned, rested, TALK_QUOTES, talkWords, touched } from '../src/components/learned.ts'

/*
 * Asked for: when the Bitácora says Faro learned something about you, resting the pointer on it or touching it
 * shows a bubble with what it learned, and a small «talk about this» button under it.
 *   - the line opens a bubble when the pointer rests on it (and it goes when the pointer does) or when it is touched
 *     (and it stays until touched again, or anywhere else);
 *   - «Hablar sobre esto» takes her to the chat with what it is about already in the field: nothing is sent, and
 *     nothing she had written is lost;
 *   - the Bitácora's lines of «Aprendí…» and the note «Aprendí algo de ti» are both such lines; while the note's
 *     bubble is open no note goes by itself.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const WORDS = { about: 'Sobre esto que aprendiste de mí:', profile: 'Quiero hablar de lo que sabes de mí.' }

test('the bubble: resting opens it and leaving closes it; a touch keeps it until the next touch', () => {
  assert.equal(rested('closed'), 'resting')
  assert.equal(left('resting'), 'closed')
  // A touch decides: the pointer coming or going does not undo it.
  assert.equal(touched('closed'), 'kept')
  assert.equal(touched('resting'), 'kept')
  assert.equal(left('kept'), 'kept')
  assert.equal(rested('kept'), 'kept')
  assert.equal(touched('kept'), 'closed')
  assert.equal(left('closed'), 'closed')
})

test('what the Mac answers is read with care', () => {
  assert.deepEqual(readLearned({ items: [{ id: 'm1', text: ' Vive en Valencia. ' }, { id: 'm2', text: '   ' }, { text: 'sin id' }, 'x', null], more: 2.7, profile: '  ' }), { items: [{ id: 'm1', text: 'Vive en Valencia.' }], more: 2 })
  assert.deepEqual(readLearned(null), { items: [], more: 0 })
  assert.deepEqual(readLearned({ items: 'no', more: -4, profile: ' Sobre ti ' }), { items: [], more: 0, profile: 'Sobre ti' })
  assert.equal(hasLearned(readLearned(null)), false)
  assert.equal(hasLearned(readLearned({ profile: 'Sobre ti' })), true)
})

test('«Hablar sobre esto» starts the field with what it is about, for her to finish', () => {
  const one = readLearned({ items: [{ id: 'm1', text: 'Prefiere las respuestas cortas.' }] })
  assert.equal(talkWords(one, WORDS), 'Sobre esto que aprendiste de mí:\n«Prefiere las respuestas cortas.»\n')
  // Many things: only a few are quoted, or they would bury what she wants to say.
  const many = readLearned({ items: Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, text: `Cosa ${i}` })) })
  assert.equal(talkWords(many, WORDS).split('\n').filter((l) => l.startsWith('«')).length, TALK_QUOTES)
  assert.equal(talkWords(readLearned({ profile: 'Sobre ti…' }), WORDS), 'Quiero hablar de lo que sabes de mí. ')
  assert.equal(talkWords(readLearned({}), WORDS), '')
})

test('the words go to the chat in front at once, or wait for the chat to come to the front; nothing of hers is lost', () => {
  const bubble = read('ui/Learned.tsx')
  assert.match(bubble, /requestComposerText\(words\)\n  if \(pendingComposerText\(\)\) openChat\(\)/)
  // Read when it opens, never before.
  assert.match(bubble, /useEffect\(\(\) => \{\n    if \(!open\) return\n    let alive = true\n    learned\(key\.split\(','\)\)/)
  // Only a pointer that can rest opens it by resting: a finger touches.
  assert.match(bubble, /if \(e\.pointerType !== 'mouse'\) return/)
  const chat = read('views/Faro.tsx')
  assert.match(chat, /const take = \(\) => \{\n      if \(!id \|\| !loaded \|\| !active\) return\n      const words = takeComposerText\(\)\n      if \(words\) composer\.current\?\.quote\(words\)\n    \}\n    take\(\)\n    window\.addEventListener\('faro:composer-text', take\)/)
  const composer = read('chat/Composer.tsx')
  assert.match(composer, /quote: \(value\) => \{\n        const el = field\.current\n        const next = el\?\.value\.trim\(\) \? `\$\{value\}\$\{el\.value\}` : value/)
  const store = read('api/store.ts')
  assert.match(store, /return c && Date\.now\(\) - c\.at < 30_000 \? c\.text : undefined/)
})

test('the Bitácora’s «Aprendí…» and the note «Aprendí algo de ti» open it; an open bubble holds the notes', () => {
  const page = read('views/Bitacora.tsx')
  assert.match(page, /\{d\.parts\?\.length \? \(\n\s+<Learned ids=\{d\.parts\}>/)
  const store = read('api/store.ts')
  // Only when something was learned: a follow-up alone has nothing to show.
  assert.match(store, /toast\(tx\('store\.aprendiAlgoDeTi'\), [^\n]*, 'memory', typeof e\.item\.id === 'string' && \(e\.item\.detail\?\.learned > 0 \|\| e\.item\.detail\?\.profile === true\) \? \[e\.item\.id\] : undefined\)/)
  const notices = read('ui/Notices.tsx')
  assert.match(notices, /n\.learned\?\.length \? \(\n\s+<Learned key=\{n\.id\} ids=\{n\.learned\} className="notice-learned" onOpen=\{setReading\}>/)
  assert.match(notices, /useEffect\(\(\) => \{\n    holdToasts\(reading\)\n    return \(\) => holdToasts\(false\)\n  \}, \[reading\]\)/)
  assert.match(notices, /if \(!toasts\.length \|\| reading\) return/)
  for (const lang of ['es', 'en']) assert.match(read(`i18n/${lang}/ui.ts`), /\n  hablarDeEsto: '[^']+',\n  loQueAprendi: '[^']+',/, lang)
  assert.match(read('i18n/en/ui.ts'), /hablarDeEsto: 'Talk about it'/)
  // In «He hecho» the bubble's own lines are not that list's rows, and it floats over what comes after.
  const css = read('styles/bitacora.css')
  assert.match(css, /\.learned-list li,\n\.done \.learned-list li \{\n  display: block;/)
  assert.match(css, /\.bt-body > :has\(\.learned-bubble\) \{\n  position: relative;\n  z-index: 5;/)
})

test('Esc closes the bubble and is spent there: a card holding the keys does not also take it as «No» (A112)', async () => {
  const code = read('ui/Learned.tsx')
  assert.match(code, /if \(e\.key !== 'Escape'\) return\n\s+e\.preventDefault\(\)\n\s+setBubble\('closed'\)/)
  // Capture phase, so it runs before the card's own listener whatever the order they were added in.
  assert.match(code, /addEventListener\('keydown', esc, true\)/)
  assert.match(code, /removeEventListener\('keydown', esc, true\)/)
  const { keyAnswer } = await import('../src/components/approval-model.ts')
  assert.equal(keyAnswer({ key: 'Escape', defaultPrevented: true }, 10_000), null)
})

test('a conversation that is gone from under the screen sends it to the agent\'s current one (A080)', () => {
  const code = read('views/Faro.tsx')
  assert.match(code, /status === 404 && agentId\) \{\n\s+remembered = null\n\s+void open\(agentId\)/)
  // It is also checked again when the connection returns (a Mac restart ends the incognito chats).
  assert.match(code, /\[id, version, epoch, agentId, open\]/)
})

test('what she forgets is never shown again from a copy kept for later (A211)', () => {
  const code = read('ui/Learned.tsx')
  // The copy goes when the bubble closes (and the words it showed with it), and a memory change reads it again.
  assert.match(code, /return \(\) => \{\n      alive = false\n(?:.*\n)*?      read\.delete\(key\)\n      setSaid\(null\)\n    \}\n  \}, \[open, key, memory\]\)/)
  assert.match(code, /const memory = useStore\(\(s\) => s\.versions\.memory \?\? 0\)/)
  assert.doesNotMatch(code, /kept while the page lives/)
  assert.match(read('api/store.ts'), /e\.type === 'memory\.updated'\) bump\(/)
})
