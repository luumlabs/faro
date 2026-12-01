import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * The window's disk cache (audit 2, A053/A055): older versions kept her pictures there for a year, past a deleted
 * chat, the end of an incognito one and «Borrar todo». Every start empties it.
 */

test('every start empties the default session disk cache', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const ready = main.slice(main.indexOf('app.whenReady().then('))
  assert.ok(ready.length < main.length, 'whenReady is there')
  const start = ready.slice(0, ready.indexOf('showWindow()'))
  assert.match(start, /session\.defaultSession\.clearCache\(\)/, 'before the window opens')
})
