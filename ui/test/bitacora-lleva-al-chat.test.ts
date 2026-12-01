import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * Reported: the Bitácora said the morning summary was done, but not where to read it, with no way to go to its chat.
 *   - a line of «He hecho» that happened in a conversation is a button that opens it (the server says which:
 *     server/test/bitacora-lleva-al-chat.test.ts); one with nowhere to go stays as words she can select;
 *   - the day's headline is the morning summary's: it opens the conversation where the summary was written;
 *   - both go where a notice would (openTarget): the chat, on that very conversation.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('a line of «He hecho» opens the conversation it happened in; with none, it is only words', () => {
  const page = read('views/Bitacora.tsx')
  assert.match(
    page,
    /\) : d\.agentId && d\.conversationId \? \(\n\s+<button type="button" className="done-line" onClick=\{\(\) => openTarget\(\{ kind: 'conversation', agentId: d\.agentId!, conversationId: d\.conversationId \}\)\}>/,
  )
  assert.match(page, /\) : \(\n\s+<>\n\s+<span className="done-when">\{clock\(d\.at\)\}<\/span>\n\s+<span className="selectable">\{d\.text\}<\/span>/)
  const today = read('api/today.ts')
  assert.match(today, /export interface DoneItem \{[^}]*agentId\?: string\n\s+conversationId\?: string\n/)
})

test("the day's headline opens the morning summary, whichever of its two places it is said in", () => {
  const page = read('views/Bitacora.tsx')
  assert.match(page, /headline && brief\?\.agentId && brief\.conversationId \? \(\n\s+<button type="button" className="bt-sum-open" onClick=\{\(\) => openTarget\(\{ kind: 'conversation', agentId: brief\.agentId!, conversationId: brief\.conversationId \}\)\}>/)
  assert.match(page, /<p className="bt-sum">\n\s+\{owed \|\| !headline \? \([\s\S]*?\) : \(\n\s+said\n\s+\)\}\n\s+<\/p>\n\s+\)\}\n\s+\{owed && headline && <p className="bt-sum bt-sum-more">\{said\}<\/p>\}/)
  // The sentence that says what waits for her takes her to it, and the line under the field does not say it again.
  assert.match(page, /<button type="button" className="bt-sum-jump" onClick=\{\(\) => jumpTo\('bt-ask-sec'\)\}>\n\s+\{sum\}/)
  assert.match(page, /waiting: sumSaysWaiting \? 0 : waiting/)
})

test('a line that is touched says so, and is tall enough for a finger', () => {
  const css = read('styles/bitacora.css')
  // The whole row is the button (it spans the line's columns: hour, words, arrow), and its padding makes it 44 px tall.
  assert.match(css, /\.done-line \{\n  grid-column: 1 \/ -1;\n  display: grid;\n  grid-template-columns: var\(--bt-hour\) minmax\(0, 1fr\) auto;[^}]*margin: -7px 0;\n  padding: 7px 0;/)
  assert.match(read('views/Bitacora.tsx'), /<span>\{d\.text\}<\/span>\n\s+<Icon name="chevron" size=\{12\} className="chev" \/>/)
})
