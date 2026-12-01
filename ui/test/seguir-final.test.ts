import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { followsEnd, HOLD_MAX, keepsPlace, LOOSE_MS } from '../src/components/chat/turn.ts'

/*
 * The chat follows its last words (src/components/chat/turn.ts, followsEnd; views/Chat.tsx's scroll). It used to let go
 * on any scroll event more than 80 px from the end: the event of its own scroll to the end often arrives after her
 * bubble's live turn (~90 px) has grown under it, so after she sent a message the view stopped 88–190 px short, the
 * line under the composer and the answer off screen. Only her own scroll upwards may let go now.
 */

test('content growing below never lets go: the scroll event of a scroll to the end, with the live turn already in', () => {
  // At the end (top 1000), the live turn grows 90 px, then the scroll event of the scroll to the end arrives.
  assert.equal(followsEnd({ stuck: true, gap: 90, top: 1000, lastTop: 1000 }), true)
  assert.equal(followsEnd({ stuck: true, gap: 190, top: 1000, lastTop: 1000 }), true)
  // The scroll to the end itself moves down: still following, whatever is left to go.
  assert.equal(followsEnd({ stuck: true, gap: 140, top: 1090, lastTop: 1000 }), true)
})

test('her scroll up past the threshold lets go; back near the end it follows again', () => {
  assert.equal(followsEnd({ stuck: true, gap: 400, top: 600, lastTop: 1000 }), false)
  // Still away, scrolling down a little: it does not follow yet.
  assert.equal(followsEnd({ stuck: false, gap: 300, top: 700, lastTop: 600 }), false)
  // Content grows while she reads above: it stays where she is.
  assert.equal(followsEnd({ stuck: false, gap: 500, top: 700, lastTop: 700 }), false)
  // Near the end again (her scroll, or ↓): it follows.
  assert.equal(followsEnd({ stuck: false, gap: 40, top: 1160, lastTop: 700 }), true)
})

test('a small scroll up near the end keeps following; the page shrinking under the end is not her', () => {
  assert.equal(followsEnd({ stuck: true, gap: 30, top: 970, lastTop: 1000 }), true)
  // The live turn folds into the answer and the page gets shorter: the browser clamps the scroll at the end.
  assert.equal(followsEnd({ stuck: true, gap: 0, top: 880, lastTop: 1000 }), true)
  // A threshold of its own.
  assert.equal(followsEnd({ stuck: true, gap: 100, top: 900, lastTop: 1000, near: 120 }), true)
})

test('only her input lets go: a decrease with no input of hers in the last 300 ms keeps following', () => {
  // After a send the composer shrank 4 px and the browser pulled the scroll back by 4 px, 93 px from the end.
  assert.equal(followsEnd({ stuck: true, gap: 93, top: 1525, lastTop: 1529, hers: false }), true)
  // Something above folded (a step's details) and the page moved up 120 px, far from the end: still not hers.
  assert.equal(followsEnd({ stuck: true, gap: 400, top: 880, lastTop: 1000, hers: false }), true)
  // And when it was not following, a decrease that is not hers does not make it follow either.
  assert.equal(followsEnd({ stuck: false, gap: 400, top: 880, lastTop: 1000, hers: false }), false)
})

test('a clamp-driven decrease keeps following, even right after her input', () => {
  // At the very end, the page got shorter (the live line folded into the actions): the browser clamps the top.
  assert.equal(followsEnd({ stuck: true, gap: 0.5, top: 1525, lastTop: 1529, hers: true, clamped: true }), true)
  // Clamped with a threshold of 0 (the gap test alone would not save it).
  assert.equal(followsEnd({ stuck: true, gap: 1, top: 1525, lastTop: 1600, hers: true, clamped: true, near: 0 }), true)
})

test('her wheel, finger, PageUp or the scroll bar going up let go', () => {
  // Wheel or finger: the scroll event that follows her input, 400 px from the end.
  assert.equal(followsEnd({ stuck: true, gap: 400, top: 600, lastTop: 1000, hers: true }), false)
  // PageUp: one page up at once.
  assert.equal(followsEnd({ stuck: true, gap: 700, top: 300, lastTop: 1000, hers: true }), false)
  // Her small scroll up near the end keeps following (inside the threshold).
  assert.equal(followsEnd({ stuck: true, gap: 40, top: 960, lastTop: 1000, hers: true }), true)
})

/*
 * Reported: while Faro takes actions, folding their details, or a browser or computer-use window closing, left the
 * chat up high over blank space. While Faro worked, the page kept the tallest it had been:
 * the steps she folded and the picture that went away left their whole height blank until the work was over.
 * Now only a few lines keep their place (turn.ts keepsPlace); the rest comes down.
 */

test('at work, a few lines that folded keep their place and nothing moves; the next words fill it', () => {
  // Words that turned out to be a note fold into the line: 52 px less.
  assert.deepEqual(keepsPlace({ floor: 1000, natural: 948, working: true, loose: false }), { floor: 1000, tail: 52, close: false })
  // The next words grow into that place, and past it.
  assert.deepEqual(keepsPlace({ floor: 1000, natural: 980, working: true, loose: false }), { floor: 1000, tail: 20, close: false })
  assert.deepEqual(keepsPlace({ floor: 1000, natural: 1040, working: true, loose: false }), { floor: 1040, tail: 0, close: false })
})

test('the steps she folds and a picture that goes away come down at once, at work or not', () => {
  // She had opened the steps (the page grew to 1400) and folds them: the tail takes it for the frame, then closes.
  assert.deepEqual(keepsPlace({ floor: 1400, natural: 1000, working: true, loose: true }), { floor: 1000, tail: 400, close: true })
  // Even a short list of hers is not left as a blank.
  assert.deepEqual(keepsPlace({ floor: 1060, natural: 1000, working: true, loose: true }), { floor: 1000, tail: 60, close: true })
  // A picture folding frame by frame: each frame's difference is let go of, none adds up.
  let floor = 1300
  for (const natural of [1290, 1270, 1240, 1200, 1150, 1100, 1050, 1000]) {
    const next = keepsPlace({ floor, natural, working: true, loose: true })
    assert.equal(next.close, true)
    assert.equal(next.tail, floor - natural)
    floor = next.floor
  }
  assert.equal(floor, 1000)
})

test('more than a few lines is never held, whoever folded it; and nothing is once the work is over', () => {
  // A card she answered while it worked: its whole height would have stayed blank for the rest of the run.
  assert.deepEqual(keepsPlace({ floor: 1200, natural: 1200 - HOLD_MAX - 1, working: true, loose: false }), { floor: 1200 - HOLD_MAX - 1, tail: HOLD_MAX + 1, close: true })
  assert.equal(keepsPlace({ floor: 1200, natural: 1200 - HOLD_MAX, working: true, loose: false }).close, false)
  // The work is over: what was held closes.
  assert.deepEqual(keepsPlace({ floor: 1000, natural: 948, working: false, loose: false }), { floor: 948, tail: 52, close: true })
  // Nothing folded: the tail is left as it is (it may be closing).
  assert.deepEqual(keepsPlace({ floor: 948, natural: 960, working: false, loose: false }), { floor: 960, close: false })
  assert.deepEqual(keepsPlace({ floor: 948, natural: 960, working: true, loose: true }), { floor: 960, close: false })
})

test('the page asks the rule, and says when something is hers to fold or a picture goes away', () => {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
  const follow = read('chat/follow.ts')
  assert.match(follow, /const next = keepsPlace\(\{ floor: floor\.current, natural, working: holding\.current, loose: now < loose\.current \}\)/)
  // A tail that is closing is left alone until it has: longer than the transition and the picture's fold (520 ms).
  assert.match(follow, /loose\.current = Math\.max\(loose\.current, now \+ LOOSE_MS\)\n\s+closing\.current = requestAnimationFrame\(\(\) => setTail\(0, true\)\)/)
  assert.match(follow, /release: \(\) => \{\n\s+loose\.current = performance\.now\(\) \+ LOOSE_MS/)
  assert.match(read('styles/tokens.css'), /--calm: 520ms;/)
  assert.ok(LOOSE_MS > 2 * 520)
  const line = read('chat/WorkLine.tsx')
  assert.match(line, /if \(!live\) follow\?\.letGo\(\)\n[^\n]*\n\s+else if \(open\) follow\?\.release\(\)\n\s+setOpen\(!open\)/)
  assert.match(line, /const pictured = !!surface && surface\.foldSince === undefined\n\s+useLayoutEffect\(\(\) => \(pictured \? \(\) => follow\?\.release\(\) : undefined\), \[pictured, follow\]\)/)
})
