import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toolOutcome } from '../../shared/tool-outcome.ts'
import type { Message } from '../src/api/store.ts'
import { describeStep, stateNote, stepState, type Step } from '../src/components/chat/steps.ts'

/*
 * What a step may claim (carried from ui/test/tool-outcome.test.ts; the classifier is imported now, not sliced out of
 * its source: components/chat/steps.ts has no screen in it any more). A receipt marked `blocked` or `unverified`
 * never reads as done, and the absence of a mark is not a success either: the old words still decide.
 */

const handback = 'Tu persona te devolvió el control del navegador (pulsó «Listo, sigue»). Cloudflare rechazó la verificación (código 600010). La página sigue bloqueada.'
const step = (content: string, outcome?: unknown, name = 'browser_verification'): Step => ({ id: 'call', name, args: {}, pending: false, result: { id: 'result', role: 'tool', toolCallId: 'call', content, outcome } as unknown as Message })

test('structured terminal/unknown results survive JSON transport and cannot become done', () => {
  for (const outcome of ['blocked', 'unverified'] as const) {
    const s = JSON.parse(JSON.stringify(step('Input sent', outcome)))
    assert.equal(stepState(s, false), outcome)
  }
})

test('legacy terminal handback is blocked while ordinary pages quoting that receipt remain normal', () => {
  assert.equal(stepState(step(handback), false), 'blocked')
  assert.equal(stepState(step('Cloudflare rechazó la verificación (código 600010). La página sigue bloqueada.'), false), 'blocked')
  assert.equal(stepState(step('Tu persona te devolvió el control del navegador (pulsó «Listo, sigue»). Comprueba el resultado de la tarea; devolver el control no confirma que se completara.'), false), 'unverified')
  for (const content of [`Ahora en: Docs — https://example.test\n\n${handback}`, `# Article\nhttps://example.test\n\nCloudflare rechazó la verificación (código 600010).`, 'Read 600010 rows']) {
    assert.equal(stepState(step(content, undefined, 'browser_snapshot'), false), 'done')
  }
  assert.equal(stepState(step(handback, undefined, 'file_read'), false), 'done')
})

test('legacy normal, permission, error and running steps keep their prior meaning', () => {
  assert.equal(stepState(step('Ahora en: Example — https://example.test', undefined, 'browser_snapshot'), false), 'done')
  assert.equal(stepState(step('Le pedí permiso a tu persona para «Enviar».'), false), 'asked')
  assert.equal(stepState(step('Tu persona dijo que no'), false), 'declined')
  assert.equal(stepState(step('Error: fixture'), false), 'failed')
  assert.equal(stepState({ ...step(handback, 'blocked'), pending: true }, true), 'waiting')
})

test('malformed and future metadata cannot claim a verified state or override a legacy terminal receipt', () => {
  for (const value of ['verified', {}, { status: 'verified' }, null, 1]) {
    assert.equal(toolOutcome(value), undefined)
    assert.equal(stepState(step(handback, value), false), 'blocked')
    assert.equal(stepState(step('Error: fixture', value), false), 'failed')
  }
})

test('the words of a blocked or unconfirmed step never say it was done', () => {
  for (const outcome of ['blocked', 'unverified'] as const) {
    const s = step('Ahora en: Tienda — https://tienda.example/pago', outcome, 'browser_click')
    const view = describeStep(s, new Map(), true)
    // Not «Pulsé en la página»: the neutral title, and the state as its note.
    assert.doesNotMatch(view.title, /Puls[éo]/)
    assert.equal(view.note, stateNote(outcome, s.result?.content))
    assert.ok(view.note)
  }
  // The same step with no mark reads in the agent's own voice, done.
  assert.match(describeStep(step('Ahora en: Tienda — https://tienda.example/pago', undefined, 'browser_click'), new Map(), true).title, /^Pulsé/)
})
