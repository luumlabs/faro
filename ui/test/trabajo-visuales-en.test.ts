// The line over an answer, in English (FARO_LANG=en before anything loads, as i18n-en.test.ts does): each piece
// says what it is, and the house's English work lines have no subject.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '../src/api/store.ts'

process.env.FARO_LANG = 'en'

test('each piece says what it is in English, with no subject', async () => {
  const { workSummary } = await import('../src/components/chat/work.ts')
  const { readBoard } = await import('../../server/src/tools/visual-schema.ts')
  const line = (piece: Record<string, unknown>) => {
    const args = { charts: [piece] }
    const r = readBoard(args)
    assert.ok(r.value, JSON.stringify(r.issues))
    const turn = [
      { id: 'a', seq: 1, conversationId: 'c', role: 'assistant', content: '', source: 'agent', hidden: false, createdAt: '', toolCalls: [{ id: 'k1', name: 'show_chart', arguments: JSON.stringify(args) }] },
      { id: 'r', seq: 2, conversationId: 'c', role: 'tool', content: 'ok', toolCallId: 'k1', toolName: 'show_chart', source: 'tool', hidden: false, createdAt: '', visual: r.value },
    ] as Message[]
    return workSummary(turn).text
  }
  const lines = [
    line({ type: 'calendar', events: [{ date: '2026-11-24', title: 'Dentist' }] }),
    line({ type: 'steps', items: ['Ask for quotes', 'Choose'] }),
    line({ type: 'checklist', items: ['Passport'] }),
    line({ type: 'timeline', events: [{ date: '2026-01-10', title: 'Signing' }, { date: '2026-03-01', title: 'Keys' }] }),
    line({ type: 'comparison', options: [{ name: 'Train', pros: ['Comfy'] }, { name: 'Car', pros: ['Free'] }] }),
    line({ type: 'tree', root: { label: 'Home', children: [{ label: 'Kitchen' }] } }),
    line({ type: 'diagram', nodes: [{ id: 'a', label: 'Order' }, { id: 'b', label: 'Payment' }], edges: [{ from: 'a', to: 'b' }] }),
    line({ type: 'quadrant', points: [{ label: 'Read', x: 0.2, y: 0.8 }] }),
    line({ type: 'kpi', items: [{ label: 'Sales', value: 120 }] }),
  ]
  assert.deepEqual(lines, ['Showed you a calendar', 'Laid out the steps', 'Made a checklist', 'Made a timeline', 'Put together a comparison', 'Drew a tree diagram', 'Drew a diagram', 'Drew a quadrant chart', 'Pulled together the figures'])
  for (const l of lines) assert.doesNotMatch(l, /^I |[áéíóúñ]/, l)
})
