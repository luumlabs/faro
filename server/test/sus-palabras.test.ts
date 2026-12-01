import { test } from 'node:test'
import assert from 'node:assert/strict'

/*
 * One answer to «did she say this?» (shared/her-words.ts).
 *
 * Her messages and several things Faro writes itself are stored the same way. Until 12 Nov 2026 three predicates and
 * seven hand-written filters each had their own list, and they disagreed: what a watch found (text from outside)
 * was not hers for the step that needs her word, and was hers for what a memory quotes as evidence, for what a
 * chat is titled after and for the bubble on her screen. A result another agent handed back, or the note about a
 * step she approved (which quotes a title the model wrote), was «PERSONA» in what reflection reads.
 */

const { herWord, isPersonSaid } = await import('../../shared/her-words.ts')
const { compactedSpeaker, speaker } = await import('../src/memory/reflect.ts')

const said = (source: string, hidden = false) => ({ role: 'user', source, hidden })

test('what she typed or dictated is hers; what Faro writes as a message is not, whatever it says', () => {
  for (const source of ['mac', 'iphone']) assert.ok(herWord(said(source)) && isPersonSaid(said(source)), source)
  // Notes of Faro's own, and what comes from outside through one.
  for (const source of ['approval', 'continue', 'tool-image', 'note', 'error', 'stop', 'stopped', 'paused', 'watch', 'vault-receipt']) {
    assert.equal(herWord(said(source)), false, source)
    assert.equal(isPersonSaid(said(source)), false, source)
  }
  // What Faro asks of itself.
  for (const source of ['heartbeat', 'today', 'intro', 'interrupted', 'faro', 'homebrew', 'vigia', 'digest', 'automation', 'system', 'finance-review']) assert.equal(herWord(said(source)), false, source)
  // Another agent, a hidden message, the model.
  assert.equal(herWord(said('agent:Finanzas')), false)
  assert.equal(herWord(said('mac', true)), false)
  assert.equal(herWord({ role: 'assistant', source: 'mac' }), false)
  assert.equal(herWord({ role: 'user' }), true, 'an old message without a source was hers')
})

test('a routine’s order stays something she had written down (isPersonSaid), without being her words in this chat', () => {
  assert.equal(isPersonSaid(said('heartbeat')), true)
  assert.equal(herWord(said('heartbeat')), false)
})

test('what reflection and compaction read never call «PERSONA» or «user» what she did not write', () => {
  const agent = { name: 'Faro' }
  const m = (source: string, hidden = false) => ({ role: 'user' as const, source, hidden, toolName: undefined })
  assert.equal(speaker(m('mac'), agent), 'PERSONA')
  assert.equal(speaker(m('heartbeat'), agent), 'TAREA PROGRAMADA (no la persona)')
  assert.equal(speaker(m('agent:Finanzas'), agent), 'FINANZAS (otro agente, no la persona)')
  assert.equal(speaker(m('watch'), agent), 'FARO (sistema)')
  // Compaction reads hidden messages too (includeHidden): a step's note, what a look found, a result coming back.
  assert.equal(compactedSpeaker(m('iphone')), 'user')
  for (const [source, hidden] of [['watch', false], ['watch', true], ['approval', true], ['task', true], ['heartbeat', false]] as const) assert.equal(compactedSpeaker(m(source, hidden)), 'nota de Faro (no la persona)', source)
  assert.equal(compactedSpeaker(m('agent:Finanzas', true)), 'otro agente (Finanzas, no la persona)')
  assert.equal(compactedSpeaker({ role: 'tool', source: 'tool', toolName: 'mail_read' } as any), 'tool(mail_read)')
})
