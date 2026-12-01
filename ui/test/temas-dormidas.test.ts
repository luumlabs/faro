// The sessions sheet (chat/Sessions.tsx): with the trunk, her branches awake, then the ones asleep under their own
// heading, then the tasks' conversations and the incognito ones; the trunk is its own row above them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sheetSections } from '../src/chat/sheet-sections.ts'

const c = (id: string, extra: { kind?: string; incognito?: boolean } = {}) => ({ id, ...extra })

test('branches asleep are listed apart from the awake ones, and nothing else moves', () => {
  const list = [c('trunk'), c('kyoto'), c('garden'), c('old-trip'), c('routine', { kind: 'task' }), c('secret', { incognito: true })]
  const sections = sheetSections(list, 'trunk', new Set(['old-trip']))
  assert.deepEqual(sections.map((s) => [s.kind, s.rows.map((r) => r.id)]), [
    ['branch', ['kyoto', 'garden']],
    ['dormant', ['old-trip']],
    ['task', ['routine']],
    ['private', ['secret']],
  ])
  // Without the trunk (an older Mac, another agent): one list, as before.
  assert.deepEqual(sheetSections(list, undefined, new Set(['old-trip']))[0]?.rows.map((r) => r.id), list.map((r) => r.id))
  assert.deepEqual(sheetSections(null, 'trunk', new Set()).map((s) => s.rows.length), [0, 0, 0, 0])
})

test('every branch asleep is marked, also the old ones beyond the most recent the Mac lists; an older Mac marks what it lists', async () => {
  const { asleepIn } = await import('../src/chat/sheet-sections.ts')
  const recent = Array.from({ length: 60 }, (_, i) => ({ id: `rama-${i}`, status: 'active' }))
  assert.deepEqual([...asleepIn({ branches: recent, dormantIds: ['viaje-2024', 'huerto-viejo'] })], ['viaje-2024', 'huerto-viejo'])
  assert.deepEqual([...asleepIn({ branches: [...recent, { id: 'dormida', status: 'dormant' }] })], ['dormida'])
  assert.deepEqual([...asleepIn({ dormantIds: [7, 'ok', null] })], ['ok'])
  assert.deepEqual([...asleepIn(null)], [])
})
