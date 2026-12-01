import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EngineError, MacEngine, computerTools, explain, setMacEngine, stateText } from '../src/tools/computer.ts'
import type { Tool } from '../src/tools/types.ts'

test('locked observations from an older helper cannot suggest foreground, replay, or expose a phantom tree', () => {
  const text = stateText({ app: { name: 'Fixture' }, locked: true, text: 'PhantomRepeatedWindow', menubar: 'File', unchanged: true, warning: 'the app has no window open' }, { acted: true })
  assert.match(text, /sesión.*bloqueada/)
  assert.match(text, /navegador interno/)
  assert.ok(!text.includes('PhantomRepeatedWindow'))
  assert.ok(!text.includes('foreground: true'))
  assert.ok(!text.includes('al_frente: true'))
  assert.ok(!text.includes('Sin cambios visibles'))
  assert.match(stateText({ app: { name: 'Fixture' }, text: 'RealWindow', locked: false }), /RealWindow/)
})

test('a native lock is not mistaken for missing permission and completed steps remain explicit', () => {
  const error = explain(new EngineError('Private native text must stay out', 'screen_locked', 1, [{ action: 'click' }]))
  assert.equal((error as any).code, 'screen_locked')
  assert.match(error.message, /los 1 pasos anteriores sí se hicieron/)
  assert.match(error.message, /Conserva el encargo/)
  assert.match(error.message, /Nunca pidas su clave por chat/)
  assert.ok(!error.message.includes('Private native text'))
  assert.ok(!error.message.includes('Abrir Ajustes'))
})

/*
 * 16 Nov: with her Mac unlocked, the installed protection could not be verified (its broker was installed root-only),
 * and every mac_* step came back as «La sesión de la Mac está bloqueada» for a whole day. A refusal of the protection
 * says so, with the one thing that fixes it; only a real lock is a lock.
 */
test('a refusal of protected access on an unlocked Mac is not called a lock, and says what fixes it', () => {
  const service = explain(new EngineError('Protected access could not authorize this task: signingUnavailable(100013)', 'protected_unavailable', undefined, undefined, { reason: 'service' }))
  assert.equal((service as any).code, 'protected_unavailable')
  assert.doesNotMatch(service.message, /sesión de la Mac está bloqueada/)
  assert.match(service.message, /no está bloqueada/)
  assert.match(service.message, /Ajustes › Esta Mac/)
  assert.ok(!service.message.includes('signingUnavailable'), 'no native text')
  assert.ok(!service.message.includes('\n'), 'one line')
  // While a lease holds the Mac it is locked from her side, and the helper says `screen_locked`: `busy` on an unlocked
  // Mac is the protection still releasing it after a task, never «another task is using it».
  const busy = explain(new EngineError('Protected access could not authorize this task: Locked Use belongs to another connection; GUI access is unavailable.', 'protected_unavailable', undefined, undefined, { reason: 'busy' }))
  assert.match(busy.message, /aún no ha terminado de liberarla/)
  assert.match(busy.message, /en un momento/)
  assert.doesNotMatch(busy.message, /otra tarea protegida la está usando/)
  assert.doesNotMatch(busy.message, /Ajustes/)
  // An older helper's refusal carries no reason: still not a lock.
  assert.doesNotMatch(explain(new EngineError('x', 'protected_unavailable')).message, /está bloqueada\./)
  assert.match(explain(new EngineError('x', 'screen_locked')).message, /La sesión de la Mac está bloqueada/)
})

/*
 * The check after a step runs can refuse it too (the protection stopped while it ran): the step was done or partly
 * done, and only its result is not given. It used to reach the model as `internal_error` with the native Swift text.
 */
test('a refusal of the protection after the step ran says the step ran, in one Spanish line', () => {
  for (const code of ['protected_unavailable', 'screen_locked']) {
    const error = explain(new EngineError('Protected access could not authorize this task: stateUnavailable("Locked Use stopped before this GUI action.")', code, undefined, undefined, { reason: 'busy', afterStep: true }))
    assert.equal((error as any).code, code)
    assert.match(error.message, /llegó a hacerse/)
    assert.match(error.message, /antes de repetirlo/)
    assert.ok(!error.message.includes('stateUnavailable'), 'no native text')
    assert.ok(!error.message.includes('\n'), 'one line')
  }
  // A refusal before the step says nothing of the kind.
  assert.doesNotMatch(explain(new EngineError('x', 'protected_unavailable', undefined, undefined, { reason: 'busy' })).message, /llegó a hacerse/)
  assert.doesNotMatch(explain(new EngineError('x', 'screen_locked', undefined, undefined, { reason: 'busy' })).message, /llegó a hacerse/)
})

for (const scenario of [
  { name: 'structured lock', result: { observationRequired: true, observationError: { code: 'screen_locked' } }, locked: true },
  { name: 'older helper lock', result: { state: { locked: true, text: 'PhantomRepeatedWindow', screenshot: { base64: 'FakeImage', mime: 'image/png' } } }, locked: true },
  { name: 'failed capture', result: { observationRequired: true, observationError: { code: 'capture_failed', message: 'PrivateNativeText' } }, locked: false },
]) test(`a ${scenario.name} after input preserves the receipt without replay or false success`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-lock-receipt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const shot = join(dir, 'fixture.png')
  writeFileSync(shot, 'Synthetic stale frame must not reach the model')
  const observation: any = { ...scenario.result }
  if (observation.state) observation.state = { ...observation.state, screenshot: { path: shot, width: 10, height: 10 } }
  class Helper extends MacEngine {
    calls: string[] = []
    override async call<T = any>(cmd: string): Promise<T> {
      this.calls.push(cmd)
      return (cmd === 'act' ? {
        ok: true, ...observation,
        steps: [{ action: 'click', route: 'ax', engine: 'cua-driver', effect: 'confirmed' }],
      } : { ok: true }) as T
    }
  }
  const helper = new Helper()
  const ctx: any = {
    app: { db: { setting: (_: string, fallback: unknown) => fallback }, runtime: { isRunning: () => false }, activity: { add() {} } },
    agent: { id: 'locked-fixture', name: 'Fixture' }, conversationId: 'locked-fixture', runId: 'lock-after-input', signal: new AbortController().signal,
  }
  setMacEngine(helper)
  try {
    const click = computerTools.find(t => t.name === 'mac_click') as Tool<any>
    const result = await click.run({ app: 'Fixture', element: 2 }, ctx)
    if (scenario.locked) {
      assert.match(result.content, /entrada ya se envió/)
      assert.match(result.content, /se bloqueó antes de comprobar/)
      assert.match(result.content, /no los repitas automáticamente/)
    } else {
      assert.match(result.content, /no pude comprobar su resultado/)
      assert.match(result.content, /No repitas automáticamente/)
    }
    assert.ok(!result.content.includes('PhantomRepeatedWindow'))
    assert.ok(!result.content.includes('PrivateNativeText'))
    assert.equal(result.images, undefined)
    assert.ok(!result.content.startsWith('Hecho:'))
    assert.equal(helper.calls.filter(c => c === 'act').length, 1)
  } finally { helper.stop(); setMacEngine(undefined) }
})
