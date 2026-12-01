import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as handoffs from '../src/api/handoffs.ts'
import * as merging from '../src/api/messages-merge.ts'
import * as overlay from '../src/api/state-overlay.ts'
import type { TaskProgress } from '../../shared/task-progress.ts'

/*
 * The progress of a task is read two ways: live (`run.started`, `task.progress`, `run.finished`) and from the copy the
 * conversation keeps, which is read when she opens it and when its title changes. The copy answers a request, the
 * events come over a socket, and the two are not ordered against each other: an answer that left before a newer event
 * and arrives after it must not take the line back, nor give a new run the steps of the last one.
 */

const noop = () => {}
function openStore() {
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL('../src/api/store.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code
  const deps: Record<string, unknown> = {
    react: { useRef: (current: unknown) => ({ current }), useSyncExternalStore: () => undefined },
    './motion': { rafCoalesce: (f: any) => Object.assign(f, { cancel: noop, flush: noop }) },
    './messages-merge': merging,
    './drafts.ts': { releaseUnsent: noop, forgetConversationDrafts: noop },
    './notifications': { handleNoticeEvent: noop, chatOnScreen: () => undefined },
    './asks': { onAskEvent: noop, isBackground: (id: string) => id === 'cnv_bg' },
    './browser-control': { applyControl: (c: any) => c, controlFrom: () => ({}) },
    './codes.ts': { applyCodeWait: (c: any) => c, codesFrom: () => ({}) },
    './state-overlay.ts': overlay,
    './handoffs.ts': handoffs,
    './platform': { haptic: noop },
    '../components/approval-model.ts': { plainDetails: (d: any) => d },
    '../../../shared/vault-chat.ts': { isVaultSecretText: () => false },
  }
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => deps[name] ?? {}, crypto: { randomUUID: () => 'req_1' }, setTimeout, clearTimeout })
  let emit: (e: unknown) => void = noop
  module.exports.attachClient({ close: noop, onStatus: noop, on: (f: (e: unknown) => void) => (emit = f), connect: noop, get: async () => ({}) })
  return { store: module.exports, emit: (e: unknown) => emit(e) }
}

const at = (second: number) => `2026-11-22T10:00:${String(second).padStart(2, '0')}.000Z`
const progress = (step: string, second: number | undefined, over: Partial<TaskProgress> = {}) => ({ status: 'running', goal: 'Comparar vuelos', done: ['Buscó fechas'], pending: [], currentStep: step, steps: 2, round: 1, ...(second === undefined ? {} : { updatedAt: at(second) }), ...over })

test('a copy of the progress that left the Mac before a newer event does not take the line back', () => {
  const { store, emit } = openStore()
  try {
    emit({ type: 'run.started', conversationId: 'cnv_1', agentId: 'agt_1', taskProgress: progress('Paso 1', 1) })
    emit({ type: 'task.progress', conversationId: 'cnv_1', taskProgress: progress('Paso 2', 5) })
    emit({ type: 'run.finished', conversationId: 'cnv_1', taskProgress: progress('Terminado', 9, { status: 'done' }) })
    assert.equal(store.getState().taskProgress.cnv_1.currentStep, 'Terminado')
    // The conversation's answer was read before the last two events and lands now.
    store.setTaskProgress('cnv_1', progress('Paso 2', 5))
    assert.equal(store.getState().taskProgress.cnv_1.currentStep, 'Terminado', 'older: left as it is')
    store.setTaskProgress('cnv_1', progress('Terminado', 9, { status: 'done' }))
    assert.equal(store.getState().taskProgress.cnv_1.updatedAt, at(9), 'the same moment: nothing to replace')
  } finally {
    store.detachClient()
  }
})

test('a newer copy replaces an older line, and one that carries no time never replaces one', () => {
  const { store, emit } = openStore()
  try {
    emit({ type: 'task.progress', conversationId: 'cnv_1', taskProgress: progress('Paso 2', 5) })
    store.setTaskProgress('cnv_1', progress('Paso 3', 8, { status: 'done' }))
    assert.deepEqual([store.getState().taskProgress.cnv_1.currentStep, store.getState().taskProgress.cnv_1.status], ['Paso 3', 'done'], 'what the conversation has seen after the line she holds')
    store.setTaskProgress('cnv_1', progress('Sin hora', undefined))
    assert.equal(store.getState().taskProgress.cnv_1.currentStep, 'Paso 3', 'no time, no say')
    // With nothing on the line, the copy is the line, with or without a time (opening a conversation).
    store.setTaskProgress('cnv_2', progress('Sin hora', undefined))
    assert.equal(store.getState().taskProgress.cnv_2.currentStep, 'Sin hora')
  } finally {
    store.detachClient()
  }
})

test('while a run goes on the events are its progress: the last run\'s copy does not come back, and comes after it ends', () => {
  const { store, emit } = openStore()
  try {
    // A new run that has said nothing yet clears the line; the last run's copy reaches the page late.
    emit({ type: 'run.finished', conversationId: 'cnv_1', taskProgress: progress('Ayer', 3, { status: 'done' }) })
    emit({ type: 'run.started', conversationId: 'cnv_1', agentId: 'agt_1' })
    assert.equal(store.getState().taskProgress.cnv_1, undefined)
    store.setTaskProgress('cnv_1', progress('Ayer', 3, { status: 'done' }))
    assert.equal(store.getState().taskProgress.cnv_1, undefined, 'the new run has none of yesterday\'s steps')
    emit({ type: 'task.progress', conversationId: 'cnv_1', taskProgress: progress('Hoy', 20) })
    store.setTaskProgress('cnv_1', progress('Ayer', 3, { status: 'done' }))
    assert.equal(store.getState().taskProgress.cnv_1.currentStep, 'Hoy')
    emit({ type: 'run.finished', conversationId: 'cnv_1' })
    assert.equal(store.getState().taskProgress.cnv_1.status, 'done', 'the run that said something is settled')
    // (A run that ended with nothing to say is settled at the time of its event: the copy has to be newer than that.)
    store.setTaskProgress('cnv_1', progress('Cierre', undefined, { status: 'done', updatedAt: new Date(Date.now() + 60_000).toISOString() }))
    assert.equal(store.getState().taskProgress.cnv_1.currentStep, 'Cierre', 'once it ended, a newer copy of the conversation goes in')
  } finally {
    store.detachClient()
  }
})

test('a conversation the page does not show (the vigía\'s own) has no line', () => {
  const { store, emit } = openStore()
  try {
    emit({ type: 'task.progress', conversationId: 'cnv_bg', taskProgress: progress('Oculto', 1) })
    emit({ type: 'run.started', conversationId: 'cnv_bg', agentId: 'agt_1', taskProgress: progress('Oculto', 2) })
    emit({ type: 'run.finished', conversationId: 'cnv_bg', taskProgress: progress('Oculto', 3, { status: 'done' }) })
    assert.deepEqual(Object.keys(store.getState().taskProgress), [])
    assert.deepEqual(Object.keys(store.getState().running), [])
  } finally {
    store.detachClient()
  }
})
