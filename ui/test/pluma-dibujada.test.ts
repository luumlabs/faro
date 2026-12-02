// Where she writes to Faro (chat/Composer.tsx, and the field on the Logbook's first page): asked for on 2 Dec 2026,
// its controls drawn in Faro's own hand like the answer's (art/AnswerArt.tsx) instead of generic icons; stopping Faro
// is a paper button with the light of its beam going round it, not a hard ink disc; and the bubble has more room.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')
const css = read('styles/chat.css').replace(/\/\*[\s\S]*?\*\//g, '')
const block = (sheet: string, selector: string) => {
  const from = sheet.indexOf(`${selector} {`)
  assert.ok(from >= 0, selector)
  return sheet.slice(from, sheet.indexOf('}', from))
}

test('adding, speaking, sending and stopping are drawn, each with its wash and its ink', () => {
  const composer = read('chat/Composer.tsx')
  for (const act of ['attach', 'speak', 'send', 'stop']) assert.match(composer, new RegExp(`<AnswerArt act="${act}"`), act)
  assert.doesNotMatch(composer, /<Icon name="(plus|up|mic|stop)"/, 'no generic icon left for them')
  assert.match(read('views/Bitacora.tsx'), /className="round send bt-ask-go"[^>]*>\n\s+<AnswerArt act="send"/)
  const art = read('art/AnswerArt.tsx')
  for (const act of ['attach', 'speak', 'send']) assert.equal((art.match(new RegExp(`^  ${act}: `, 'gm')) ?? []).length, 2, act)
})

test('stopping Faro is a paper button with the light of its beam going round it, still when Faro is not in front', () => {
  assert.match(read('chat/Composer.tsx'), /className="round halt"[^>]*>\n\s+\{\/\*[^*]*\*\/\}\n\s+<span className="halt-ring" aria-hidden="true" \/>/)
  const halt = block(css, '.round.halt')
  assert.match(halt, /background: var\(--paper-raised\)/)
  assert.doesNotMatch(halt, /background: var\(--ink\)/, 'no hard ink disc')
  const ring = block(css, '.halt-ring')
  assert.match(ring, /var\(--beam\)/)
  assert.match(ring, /animation: halt-sweep/)
  assert.match(css, /:root\[data-away\] \.halt-ring \{\s*animation-play-state: paused;/)
  // Sending is the drawn arrow rising into a soft light of the beam, not a solid disc it would vanish on.
  assert.match(block(css, '.round.send'), /color-mix\(in srgb, var\(--beam\) \d+%, var\(--paper-raised\)\)/)
})

test('the bubble has more room inside, and its buttons too', () => {
  const composer = block(css, '.composer')
  assert.match(composer, /padding: 9px;/)
  assert.match(composer, /gap: 6px;/)
  assert.match(block(css, '.composer textarea'), /padding: 10px 8px 11px;/)
  assert.match(css, /\.composer \.round,\n\.composer \.round-gap \{\n\s*width: 40px;\n\s*height: 40px;/)
})
