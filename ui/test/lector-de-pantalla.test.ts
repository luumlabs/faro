import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { heardDone } from '../src/components/chat/turn.ts'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

// The only live region of a conversation went away with the step line, so a screen reader never heard that the
// answer was there (WCAG 4.1.3).
test('when the run ends, a screen reader hears it, with the first words of the answer', () => {
  assert.equal(heardDone('Faro respondió.', '**Hoy** el oro sube. Y mañana veremos.'), 'Faro respondió. Hoy el oro sube.')
  assert.equal(heardDone('Faro respondió.', ''), 'Faro respondió.')
  assert.equal(heardDone('Faro respondió.', 'palabra '.repeat(60)).length < 200, true)
  for (const cat of [es, en] as any[]) assert.ok(cat.chat.faroRespondio)
})

test('the live region stays in the page from the run to its end, and says the end', () => {
  const code = readFileSync(new URL('../src/chat/WorkLine.tsx', import.meta.url), 'utf8')
  assert.match(code, /\{\(live \|\| heard \|\| wasLive\.current\) && \(\n\s+<span className="sr" role="status" aria-live="polite">\n\s+\{working \? line\.text : heard\}/)
  assert.match(code, /setHeard\(heardDone\(stopped \? t\('chat\.lineStopped'\) : t\('chat\.faroRespondio'\), answer\)\)/)
  assert.doesNotMatch(code, /\{working && \(\n\s+<span className="sr"/)
})

// A live region that is created together with its text is not announced reliably (VoiceOver, WebKit): the toasts,
// the notice line and the composer's and the panel's notes keep their region in the page and change only its text.
test('the notice line, the composer note and the panel note live in a region that is always in the page', () => {
  const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')
  const notices = read('ui/Notices.tsx')
  assert.doesNotMatch(notices, /if \(!toasts\.length && !line\) return null/)
  assert.match(notices, /<div className="notices" role="status" aria-live="polite">/)
  const composer = read('chat/Composer.tsx')
  assert.match(composer, /<div role="status" aria-live="polite">\n\s+\{\(note \|\| codeTo \|\| \(secret && !locked\)\) && \(\n\s+<p className="composer-note">/)
  assert.doesNotMatch(composer, /<p className="composer-note" role="status">/)
  const quick = read('views/Quick.tsx')
  assert.match(quick, /<div className="quick-live" role="status" aria-live="polite">\n\s+\{note && \(\n\s+<p ref=\{noteEl\} className="quick-note">/)
})
