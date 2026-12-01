import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * Seen on her iPad (17 nov 2026): the amber «en 34 min» of Hoy wrapped onto two lines when the minute changed (WebKit
 * kept the column as wide as «en 35 min»), and every row under it jumped. When it gets shorter («en 10 min» to «en 9
 * min», «ahora») WebKit keeps the column wide too, so the words sit at the row's end, where every other label ends.
 */

const styles = new URL('../src/styles/', import.meta.url)
const rule = (file: string, selector: string) => {
  const css = readFileSync(new URL(file, styles), 'utf8')
  return css.match(new RegExp(`\\n${selector.replace(/[.:]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? ''
}

test('a place scrolls but never rubber-bands as a whole; the thread inside it keeps its bounce', () => {
  // The page itself neither: the browser reads it on html, never on body (in Safari, with the composer focused,
  // pulling down dragged the whole page with the finger).
  assert.match(rule('base.css', 'html'), /overscroll-behavior: none;/)
  const view = rule('shell.css', '.view')
  assert.match(view, /overflow-y: auto;/)
  assert.match(view, /overscroll-behavior: none;/)
  assert.match(rule('chat.css', '.thread'), /overscroll-behavior: contain;/)
})

test('the minutes left of an appointment stay on one line, as wide, and on a line of their own when the minute changes', () => {
  // «en 10 min» → «en 9 min» → «ahora»: under what it is (the second column of the hour line), so a shorter text
  // moves nothing beside it.
  const soon = rule('bitacora.css', '.day em')
  assert.match(soon, /white-space: nowrap;/)
  assert.match(soon, /font-variant-numeric: tabular-nums;/)
  assert.match(soon, /grid-column: 2;/)
})
