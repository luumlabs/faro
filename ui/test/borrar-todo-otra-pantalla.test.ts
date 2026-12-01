import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createDrafts } from '../src/api/drafts.ts'

/* «Borrar todo» on one device: the others do not keep the erased chats, cards and notes on screen (audit of 13 Nov 2026). */

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('«Borrar todo» on another screen makes this one start again from nothing', () => {
  const store = read('src/api/store.ts')
  // Its drafts go before the reload: the reload's pagehide would write the pending ones back.
  assert.match(store, /case 'data\.erased':\n(\s+\/\/[^\n]*\n)+\s+clearAllDrafts\(\)\n\s+location\.reload\(\)\n\s+break/)
  // That the server announces it once, after what it erased, is run for real in server/test/privacidad.test.ts.
})

test('the drafts this screen still had pending are not written back by the reload that follows «Borrar todo»', () => {
  const map = new Map<string, string>()
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, String(v)), removeItem: (k: string) => void map.delete(k), key: (i: number) => [...map.keys()][i] ?? null, get length() { return map.size } }
  const d = createDrafts({ storage: () => storage, now: () => Date.UTC(2026, 10, 13, 9), debounceMs: 300 })
  d.writeDraft('c1', false, 'lo que estaba escribiendo')
  d.clearAllDrafts()
  d.flushDrafts() // what pagehide does when location.reload() leaves the page
  assert.equal([...map.keys()].filter((k) => k.startsWith('faro.draft.')).length, 0)
  assert.equal(d.readDraft('c1'), '')
})
