import { test } from 'node:test'
import assert from 'node:assert/strict'
import { progressView } from '../src/components/chat/work.ts'
import { pendingItem } from '../../shared/task-progress.ts'

/*
 * The server stores what a step waits for as a kind and the step's title, never the words around it: she reads them
 * here, in her language (audit «runtime» 4). In Spanish; the same in English is progreso-pendiente-en.test.ts.
 */
const progress = (pending: string[]) => ({ status: 'done' as const, goal: 'Revisar facturas', done: ['Leí la bandeja'], pending, steps: 3, round: 1, updatedAt: '2026-11-23T10:00:00.000Z' })

test('each kind of pending step is worded in Spanish from its kind and title', () => {
  const pv = progressView(progress([pendingItem('verify', 'Avisar: Estado'), pendingItem('approval', 'Guardar en tu memoria «Lupe»'), pendingItem('check', 'Enviar informe'), pendingItem('resume', 'Buscar facturas')]))!
  assert.deepEqual(pv.pending, ['Verificar: Avisar: Estado', 'Esperando aprobación: Guardar en tu memoria «Lupe»', 'Comprobar si se completó: Enviar informe', 'Retomar: Buscar facturas'])
  assert.deepEqual(pv.done, ['Leí la bandeja'])
})

test('a pending item stored before the kinds existed is shown as it was written', () => {
  const pv = progressView(progress(['Verificar: Avisar: Estado', 'Esperando aprobación: Enviar correo', 'Sin etiqueta']))!
  assert.deepEqual(pv.pending, ['Verificar: Avisar: Estado', 'Esperando aprobación: Enviar correo', 'Sin etiqueta'])
})

test('the pending trail counts them as before', () => {
  const pv = progressView(progress([pendingItem('verify', 'Uno'), pendingItem('approval', 'Dos')]))!
  assert.equal(pv.pending.length, 2)
  assert.ok(pv.hasDetails)
})
