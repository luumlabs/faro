import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  afarWords,
  displayAwakeOf,
  initiativeDetail,
  initiativeOf,
  initiativeOptions,
  lockedWords,
  missingPanes,
  paneLine,
  protectionActWord,
  protectionReady,
  protectionStep,
  whileLockedOf,
  whileLockedPatch,
  type MacAccess,
  type Pane,
  type PaneTried,
  type ProtectionSetup,
} from '../src/ajustes/mac.ts'

/*
 * La Mac en «Estado», antes de dibujarla (en español): lo que falta con lo único que lo arregla, lo que pasa de
 * verdad con la pantalla bloqueada, el paso que toca de la protección, y los ajustes que solo ella puede volver a
 * subir. Nada se afirma mientras no se sabe.
 */

const access = (a: Partial<MacAccess> = {}): MacAccess => ({ accessibility: false, screenRecording: false, ...a })
const tried = (x: Partial<PaneTried> = {}): PaneTried => ({ opened: new Set<Pane>(), waiting: null, back: false, ...x })

test('only what is missing gets a line', () => {
  assert.deepEqual(missingPanes(access()), ['accessibility', 'screen'])
  assert.deepEqual(missingPanes(access({ accessibility: true })), ['screen'])
  assert.deepEqual(missingPanes(access({ accessibility: true, screenRecording: true })), [])
})

test('a missing permission: one line and the one action that fixes it', () => {
  assert.deepEqual(paneLine('accessibility', access(), tried()), { pane: 'accessibility', line: 'No puedo leer tus apps ni pulsar en ellas.', detail: '', act: 'grant' })
  assert.equal(paneLine('screen', access(), tried()).line, 'No puedo ver tu pantalla.')
  // Just opened: waiting for her to switch it on.
  assert.deepEqual(paneLine('screen', access(), tried({ opened: new Set<Pane>(['screen']), waiting: 'screen' })).detail, 'Actívalo en la lista que se abrió; aquí lo veré.')
  // She opened that list, came back and it is still missing: «Reparar» where this copy can; by hand where it cannot.
  const back = tried({ opened: new Set<Pane>(['screen']), waiting: 'screen', back: true })
  assert.equal(paneLine('screen', access({ canRepair: true }), back).act, 'repair')
  assert.equal(paneLine('screen', access({ canRepair: false }), back).act, 'grant')
  assert.match(paneLine('screen', access({ canRepair: false }), back).detail, /quítalo de la lista con −/)
  // Opened in an earlier visit to Ajustes: the same.
  assert.equal(paneLine('accessibility', access({ canRepair: true }), tried({ opened: new Set<Pane>(['accessibility']) })).act, 'repair')
  // While she is at another list she has just opened, nothing new is known about this one: its row is not offered for removal.
  assert.equal(paneLine('accessibility', access({ canRepair: true }), tried({ opened: new Set<Pane>(['accessibility', 'screen']), waiting: 'screen' })).act, 'grant')
  // «Reparar» is never offered for a list she has not opened.
  assert.equal(paneLine('accessibility', access({ canRepair: true }), tried({ opened: new Set<Pane>(['screen']) })).act, 'grant')
  // In development the row that counts is another app's: it is named, as plain text.
  assert.equal(paneLine('accessibility', access({ mismatch: true, app: { name: 'Electron‮' } }), tried()).detail, 'macOS mira el permiso de Electron␣: ese es el que hay que activar.')
})

const setup = (s: Partial<ProtectionSetup> = {}): ProtectionSetup => ({ supported: true, installed: true, test: 'idle', ...s })

test('with the screen locked: what really happens, said as it is', () => {
  assert.equal(lockedWords(false, true), 'Al bloquear la pantalla dejo tus apps. El navegador y tus conexiones siguen.')
  assert.match(lockedWords(true, true), /sigo en tus apps, con las pantallas cubiertas/)
  // Switched on without the protection ready, it does not claim to use her apps.
  assert.match(lockedWords(true, false), /Para usar tus apps falta la protección/)
  assert.equal(protectionReady(setup(), { available: true }), true)
  assert.equal(protectionReady(setup(), {}), false)
  assert.equal(protectionReady(setup(), null), false)
  assert.equal(protectionReady(setup({ installed: false }), { available: true }), false)
  assert.equal(protectionReady(null, { available: true }), false)
})

test('the protection for the locked screen: the one step that is next', () => {
  // A copy that cannot have it says nothing.
  assert.equal(protectionStep(null, null, true), null)
  assert.equal(protectionStep(setup({ supported: false, installed: false }), null, true), null)
  // Not installed: mentioned only when she wants to use the Mac locked.
  assert.equal(protectionStep(setup({ installed: false }), null, false), null)
  assert.equal(protectionStep(setup({ installed: false }), null, true)?.act, 'install')
  assert.equal(protectionStep(setup({ installed: false }), null, true)?.remove, undefined)
  // Installed: always shown, because what she installed she can remove.
  assert.deepEqual(protectionStep(setup(), { available: true }, false), { line: 'La protección para la pantalla bloqueada está instalada.', remove: true })
  assert.equal(protectionStep(setup(), { available: false, guardianAccessibility: false }, true)?.act, 'permissions')
  assert.equal(protectionStep(setup(), { available: false, guardianInputMonitoring: false }, true)?.act, 'permissions')
  assert.equal(protectionStep(setup(), { available: false, guardianAccessibility: true, guardianInputMonitoring: true }, true)?.act, 'test')
  assert.equal(protectionStep(setup(), { available: false }, true)?.remove, true)
  // The server did not answer: it is not called ready.
  assert.deepEqual(protectionStep(setup(), null, true), { line: 'La protección está instalada, pero ahora no sé si funciona.', remove: true })
  // A test under way: confirm it or leave it.
  for (const test of ['awaitingUnlock', 'verified'] as const) assert.deepEqual({ ...protectionStep(setup({ test }), null, true), line: '' }, { line: '', act: 'finish', cancel: true })
  assert.deepEqual(['install', 'permissions', 'test', 'finish'].map((a) => protectionActWord(a as 'install')), ['Instalar', 'Dar acceso', 'Probar', 'Confirmar'])
})

test('installed but its service does not answer: said as it is, with what fixes it, and no test offered that cannot pass', () => {
  // 16 Nov: the broker was installed root-only and nobody could verify it; Ajustes offered «Probar», which failed.
  const step = protectionStep(setup(), { available: false, brokerReachable: false, guardianAccessibility: null, guardianInputMonitoring: null }, true)
  assert.deepEqual(step, { line: 'La protección para la pantalla bloqueada no responde, y mientras siga así no puedo usar tus apps, ni con la Mac desbloqueada. Quítala y vuelve a instalarla.', remove: true })
  // Even with the switch off: what she installed with her password is shown, and while it fails it is said.
  assert.equal(protectionStep(setup(), { available: false, brokerReachable: false }, false)?.remove, true)
  // An older helper does not say whether it answers: nothing is claimed.
  assert.equal(protectionStep(setup(), { available: false, guardianAccessibility: true, guardianInputMonitoring: true }, true)?.act, 'test')
})

test('on the iPhone: how the Mac is, in one quiet line, or nothing', () => {
  assert.equal(afarWords({ available: true, accessibility: true, screenRecording: true }, 'background'), '')
  assert.equal(afarWords({ available: true, accessibility: false, screenRecording: true }, 'background'), 'En tu Mac me falta permiso para usar tus apps. Se da allí, en Ajustes.')
  assert.equal(afarWords({ available: true, accessibility: true, screenRecording: false }, 'background'), 'En tu Mac me falta permiso para ver la pantalla. Se da allí, en Ajustes.')
  assert.equal(afarWords({ available: true, accessibility: false, screenRecording: false }, 'stop'), 'En tu Mac me falta permiso para usar tus apps y ver la pantalla. Se da allí, en Ajustes. Con la pantalla de tu Mac bloqueada dejo tus apps.')
  // The status board already said it: not twice.
  assert.equal(afarWords({ available: true, accessibility: false, screenRecording: false }, 'stop', true), 'Con la pantalla de tu Mac bloqueada dejo tus apps.')
  // Not read yet, or a server that is not on a Mac: nothing is claimed.
  assert.equal(afarWords(undefined, undefined), '')
  assert.equal(afarWords({ available: false, accessibility: false, screenRecording: false }, 'background'), '')
  assert.equal(afarWords({ available: true }, 'background'), '')
})

test('what Faro can turn down by talking and only she can turn back up', () => {
  assert.equal(initiativeOf({ proactivity: 'observe' }), 'observe')
  assert.equal(initiativeOf({ proactivity: 'auto' }), 'auto')
  assert.equal(initiativeOf({ proactivity: 'otra' }), null)
  assert.equal(initiativeOf(undefined), null)
  assert.deepEqual(initiativeOptions(), [
    { value: 'off', label: 'Nada' },
    { value: 'observe', label: 'Te propongo' },
    { value: 'auto', label: 'Actúo' },
  ])
  assert.equal(initiativeDetail('auto'), 'Hago por mi cuenta lo que creo que te ayuda.')

  assert.equal(whileLockedOf({ macWhileLocked: 'background' }), true)
  assert.equal(whileLockedOf({ macWhileLocked: 'stop' }), false)
  assert.equal(whileLockedOf({}), null)
  assert.deepEqual(whileLockedPatch(true), { macWhileLocked: 'background' })
  assert.deepEqual(whileLockedPatch(false), { macWhileLocked: 'stop' })

  // The display switch exists only while the Mac stays always awake: anywhere else the server would switch it back off.
  assert.equal(displayAwakeOf({ keepAwake: 'always', keepDisplayAwake: false }), false)
  assert.equal(displayAwakeOf({ keepAwake: 'always', keepDisplayAwake: true }), true)
  assert.equal(displayAwakeOf({ keepAwake: 'working', keepDisplayAwake: false }), null)
  assert.equal(displayAwakeOf({ keepAwake: 'always' }), null)
  assert.equal(displayAwakeOf(null), null)
})
