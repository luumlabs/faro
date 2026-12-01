import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

/*
 * The shell's own classes belong to the shell. Every stylesheet is loaded on every screen, so a builder who names
 * something `.stage` or `.view` in another file restyles the whole app: it happened (a `.stage` for the live view
 * collapsed every place to 120px; nothing failed, the screen was simply empty).
 */

const dir = new URL('../src/styles/', import.meta.url)
const SHELL = ['app', 'top', 'top-left', 'top-right', 'places', 'place', 'place-mark', 'place-count', 'corner', 'stage', 'view', 'view-enter', 'column', 'dock']

test('no stylesheet but shell.css styles the shell\'s bare classes', () => {
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.css') && f !== 'shell.css')) {
    const css = readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const rule of css.matchAll(/(^|[}\n])\s*([^{}@]+)\{/g)) {
      for (const selector of rule[2]!.split(',').map((s) => s.trim())) {
        const bare = /^\.([a-z][a-z0-9-]*)$/.exec(selector)?.[1]
        assert.ok(!bare || !SHELL.includes(bare), `${file} styles .${bare}, which is the shell's`)
      }
    }
  }
})

test('the Mac window is dragged by the two sides of the top bar, never by the bar itself', () => {
  // A drag region swallows the clicks of everything it covers. On the whole bar, its veils (::before, ::after)
  // carried it too and covered the three words and the gear again after their own «no-drag»: nothing up there could
  // be pressed in the Mac app, while a browser tab (which has no drag regions) worked.
  const css = readFileSync(new URL('../src/styles/shell.css', import.meta.url), 'utf8')
  const block = (selector: string) => css.slice(css.indexOf(`${selector} {`), css.indexOf('}', css.indexOf(`${selector} {`)))
  assert.doesNotMatch(block('\n.top'), /app-region/)
  // Its two sides are not drag regions either: each holds what the place in front puts there (ui/TopSlots.tsx), and
  // the window is dragged by the empty stretches beside it, which are elements of their own with nothing inside.
  assert.doesNotMatch(block('\n.top-side'), /app-region/)
  assert.match(block('\n.top-drag'), /-webkit-app-region: drag;/)
  assert.match(css, /\.top \.places,\n\.top \.corner,\n\.top-slot \{\n\s*-webkit-app-region: no-drag;/)
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /<div className="top-drag" \/>/)
  assert.match(app, /platform === 'desktop' && <div className="top-drag top-lights" \/>/)
  // No element that draws a veil of its own is a drag region.
  for (const m of css.matchAll(/([^{}\n]+)::(?:before|after)\s*\{/g)) assert.doesNotMatch(block(`\n${m[1]!.trim()}`), /app-region:\s*drag/, m[1])
})

test('a state of her bubble is never a class some stylesheet styles on its own', () => {
  // It happened: a message waiting for Faro got the class `waiting`, which is the full-screen page shown while Faro
  // connects, and the bubble became a fixed layer over the chat, its words on top of everything and off the edge.
  const thread = readFileSync(new URL('../src/chat/Thread.tsx', import.meta.url), 'utf8')
  const line = /const state = (.+)/.exec(thread)?.[1] ?? ''
  const states = [...line.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!)
  assert.deepEqual(states, ['failed', 'held', 'sending'])
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.css'))) {
    const css = readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const rule of css.matchAll(/(^|[}\n])\s*([^{}@]+)\{/g)) {
      for (const selector of rule[2]!.split(',').map((s) => s.trim())) {
        const first = /^\.([a-z][a-z0-9-]*)(?![a-z0-9-])/.exec(selector)?.[1]
        assert.ok(!first || !states.includes(first), `${file} has a rule that begins with .${first}: it would restyle her bubble`)
      }
    }
  }
})

test('while Faro works, the line of what it is doing is one line and never widens the thread', () => {
  // A long step wrapped onto two lines and the next one went back to one: the whole thread rose and fell with every
  // step. Live, the words are cut with an ellipsis (the whole of each step is one tap away); the column that holds
  // them is as wide as the thread and no wider, so the cut actually happens.
  const css = readFileSync(new URL('chat.css', dir), 'utf8')
  assert.match(css, /\.work\.live \.work-text \{\n\s*white-space: nowrap;\n\s*overflow: hidden;\n\s*text-overflow: ellipsis;/)
  assert.match(css, /\.work \{[^}]*grid-template-columns: minmax\(0, 1fr\);/)
})
