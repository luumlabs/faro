import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as handoffs from '../src/api/handoffs.ts'
import { defaultReturnMode, parseHandoffs, readHandoff, returnActiveHandoff } from '../src/api/handoffs.ts'
import * as overlay from '../src/api/state-overlay.ts'
import { overlayLive } from '../src/api/state-overlay.ts'
import { noticeLine, readNotice } from '../src/api/notices/rules.ts'
import * as noticeRules from '../src/api/notices/rules.ts'
import * as merging from '../src/api/messages-merge.ts'
import * as trunkModule from '../src/components/chat/trunk.ts'
import { plainStep } from '../src/components/chat/steps.ts'
import * as plain from '../../shared/plain-title.ts'
import { healthAct } from '../src/components/health.ts'
import { liveLine, progressTrail, progressView } from '../src/components/chat/work.ts'
import type { ActiveHandoff } from '../../shared/handoffs.ts'
import type { TaskProgress } from '../../shared/task-progress.ts'
import * as sheetSectionsModule from '../src/chat/sheet-sections.ts'

/*
 * TDD contract for C6 (Rounds 1 + 2):
 *   1. Live progress & pulse in chat (C3 TaskProgress in store, refreshState stale-running cleanup, run.finished
 *      without payload, defensive overlay normalization, WorkLine, work.ts)
 *   2. Tactile feedback & burst queue clarity (Composer, AnswerArt, InkConfirm)
 *   3. Actionable held-control strip with controlId fencing, double-click ref guard, awaited 409 resync,
 *      auto-cleared stale errors, and preserved InkConfirm in Bitácora
 *   4. Dismissable & restorable health notices at the top of Ajustes (incl. MacGuide on desktop with real healthAct)
 *   5. Editorial Bitácora (quick-jump header, priority zone, Told with `why` + dismiss, live tasks with incognito
 *      privacy and stale-run filtering, ink timeline, Hoy, calm state)
 *   6. Active/waiting light pulse in Sessions (no orphan running progress, incognito step privacy)
 *   7. reduced-motion / data-still / data-away rules of the art and the Bitácora (the words: i18n-paridad.test.ts)
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

function load(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as any }
  const code = transformSync(read(file), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  runInNewContext(
    code,
    {
      module,
      exports: module.exports,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
      Promise,
      require: (name: string) => (name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : (dependencies[name] ?? {})),
      ...globals,
    },
  )
  return module.exports
}

function all(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const c of node) all(c, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const c of [node.props?.children].flat(Infinity)) all(c, pred, out)
  return out
}

const byClass = (tree: any, cls: string) =>
  all(tree, (n) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls))
const textOf = (node: any): string =>
  node == null || typeof node === 'boolean'
    ? ''
    : typeof node === 'string' || typeof node === 'number'
      ? String(node)
      : Array.isArray(node)
        ? node.map(textOf).join('')
        : textOf(node.props?.children)

const sampleProgress = (patch: Partial<TaskProgress> = {}): TaskProgress => ({
  status: 'running',
  goal: 'Comparar vuelos a Lisboa',
  done: ['Buscó fechas de salida', 'Comparó equipaje de mano'],
  pending: ['Revisar horarios de vuelta'],
  lastVerified: 'Confirmó dos opciones directas',
  currentStep: 'Revisando horarios de vuelta',
  steps: 4,
  round: 2,
  updatedAt: '2026-11-22T10:15:00.000Z',
  ...patch,
})

const sampleHandoff = (patch: Partial<ActiveHandoff> = {}): ActiveHandoff => ({
  surface: 'browser',
  conversationId: 'cnv_1',
  agentId: 'agt_main',
  controlId: 'ctrl_42',
  reason: 'handoff',
  waiting: true,
  why: 'inicia sesión en la aerolínea',
  site: 'iberia.com',
  since: 1_700_000_000_000,
  lastActivityAt: 1_700_000_000_000,
  idleMs: 1000,
  stale: false,
  canReturn: true,
  canRelease: true,
  ...patch,
})

// ── 1. Store C2/C3 events, stale-running cleanup & defensive overlay normalization ────────────────────────

test('store handles C2/C3 events, settles running progress on payloadless run.finished & refreshState, and normalizes overlay', async () => {
  let emit: (e: any) => void = () => {}
  const noop = () => {}
  let nextStateSnapshot: any = {
    me: {},
    agents: [],
    providers: [],
    approvals: [],
    running: [],
    runningAgents: {},
    taskProgress: {},
    handoffs: [],
    browser: { connected: true, control: {} },
    computer: { held: null },
  }
  const store = load(
    'api/store.ts',
    {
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
    },
    { crypto: { randomUUID: () => 'req_1' } },
  )
  store.attachClient({
    close: noop,
    onStatus: noop,
    on: (f: any) => { emit = f },
    connect: noop,
    get: async (path: string) => (path === '/api/state' ? nextStateSnapshot : {}),
  })
  try {
    emit({
      type: 'ready',
      taskProgress: {
        cnv_1: sampleProgress({ currentStep: 'Leyendo tarifas' }),
        cnv_bg: sampleProgress({ currentStep: 'Oculto' }),
      },
    })
    assert.equal(store.getState().taskProgress.cnv_1?.currentStep, 'Leyendo tarifas')
    assert.equal(store.getState().taskProgress.cnv_bg, undefined)

    // run.started -> task.progress -> run.finished WITHOUT taskProgress settles running -> done & clears currentStep.
    emit({ type: 'run.started', conversationId: 'cnv_2', agentId: 'agt_main', startedAt: '2026-11-22T10:00:00.000Z', taskProgress: sampleProgress({ goal: 'Revisar facturas', currentStep: 'Abriendo carpeta' }) })
    assert.equal(store.getState().taskProgress.cnv_2?.goal, 'Revisar facturas')
    emit({ type: 'task.progress', conversationId: 'cnv_2', taskProgress: sampleProgress({ goal: 'Revisar facturas', currentStep: 'Sumando importes', steps: 3 }) })
    assert.equal(store.getState().taskProgress.cnv_2?.currentStep, 'Sumando importes')
    emit({ type: 'run.finished', conversationId: 'cnv_2' })
    assert.equal(store.getState().taskProgress.cnv_2?.status, 'done', 'payloadless run.finished settles running status')
    assert.equal(store.getState().taskProgress.cnv_2?.currentStep, undefined)

    // run.finished WITHOUT taskProgress on a shell with no details deletes the entry entirely.
    emit({ type: 'run.started', conversationId: 'cnv_shell', agentId: 'agt_main', taskProgress: { status: 'running', done: [], pending: [], currentStep: 'Paso suelto', steps: 1, round: 1, updatedAt: '2026-11-22T10:00:00Z' } })
    emit({ type: 'run.finished', conversationId: 'cnv_shell' })
    assert.equal(store.getState().taskProgress.cnv_shell, undefined)

    // refreshState drops stale 'running' progress (cnv_1) that is no longer running on the server while keeping settled cnv_2.
    nextStateSnapshot = {
      ...nextStateSnapshot,
      running: ['cnv_live'],
      runningAgents: { cnv_live: 'agt_main' },
      taskProgress: { cnv_live: sampleProgress({ currentStep: 'En curso real' }) },
    }
    await store.refreshState()
    assert.equal(store.getState().taskProgress.cnv_1, undefined, 'stale running progress cleared on reconnect snapshot')
    assert.equal(store.getState().taskProgress.cnv_2?.status, 'done', 'settled progress retained')
    assert.equal(store.getState().taskProgress.cnv_live?.currentStep, 'En curso real')

    // handoffs.updated sorts by since; browser disconnect drops only browser holds.
    emit({
      type: 'handoffs.updated',
      handoffs: [
        sampleHandoff({ surface: 'mac', conversationId: 'cnv_mac', controlId: 'mac_9', app: 'Notes', since: 200 }),
        sampleHandoff({ surface: 'browser', conversationId: 'cnv_1', controlId: 'ctrl_1', since: 100 }),
      ],
    })
    assert.deepEqual(
      Array.from(store.getState().handoffs.map((h: ActiveHandoff) => `${h.surface}:${h.controlId}`)),
      ['browser:ctrl_1', 'mac:mac_9'],
    )
    emit({ type: 'browser.status', connected: false })
    assert.deepEqual(
      Array.from(store.getState().handoffs.map((h: ActiveHandoff) => h.surface)),
      ['mac'],
    )

    // Deleted conversation clears its taskProgress.
    emit({ type: 'conversation.updated', deleted: 'cnv_2' })
    assert.equal(store.getState().taskProgress.cnv_2, undefined)

    // overlayLive normalizes partial/malformed task.progress safely and settles payloadless run.finished.
    const overlaid = overlayLive(
      { approvals: [], running: { cnv_old: 'agt_1' }, control: {}, handoffs: [], taskProgress: { cnv_old: sampleProgress({ goal: 'Tarea previa' }) } },
      [
        { type: 'task.progress', conversationId: 'cnv_9', taskProgress: { status: 'running', currentStep: 'Paso parcial' } },
        { type: 'task.progress', conversationId: 'cnv_bad', taskProgress: { status: 'bogus' } },
        { type: 'run.finished', conversationId: 'cnv_old', error: 'timeout' },
        { type: 'handoffs.updated', handoffs: [sampleHandoff({ conversationId: 'cnv_9', controlId: 'ctrl_99' })] },
      ],
      (a) => a,
      () => false,
    )
    assert.deepEqual(overlaid.taskProgress?.cnv_9?.done, [], 'partial payload normalized with empty arrays')
    assert.deepEqual(overlaid.taskProgress?.cnv_9?.pending, [])
    assert.doesNotThrow(() => progressView(overlaid.taskProgress?.cnv_9), 'progressView never throws on partial overlay event')
    assert.equal(overlaid.taskProgress?.cnv_bad, undefined, 'invalid status rejected')
    assert.equal(overlaid.taskProgress?.cnv_old?.status, 'failed', 'payloadless errored run.finished settles to failed')
    assert.equal(overlaid.taskProgress?.cnv_old?.currentStep, undefined)
    assert.equal(overlaid.handoffs?.[0]?.controlId, 'ctrl_99')
  } finally {
    store.detachClient()
  }
})

// ── 2. Live progress & pulse in chat (work.ts + WorkLine.tsx) ─────────────────────────────────────────────

test('work.ts and WorkLine render live TaskProgress, retry count, and expandable progress drawer', () => {
  const pv = progressView(sampleProgress())
  assert.ok(pv?.hasDetails)
  assert.equal(pv.goal, 'Comparar vuelos a Lisboa')
  assert.equal(pv.done.length, 2)
  assert.equal(pv.pending.length, 1)
  assert.equal(pv.lastVerified, 'Confirmó dos opciones directas')

  const stepLine = liveLine([], { progress: sampleProgress() })
  assert.equal(stepLine.text, 'Revisando horarios de vuelta')
  assert.equal(stepLine.state, 'running')

  const retryLine = liveLine([], { retries: 2, progress: sampleProgress({ currentStep: undefined }) })
  assert.equal(retryLine.state, 'thinking')
  assert.match(retryLine.note ?? '', /2/)

  const waitLine = liveLine([], { waiting: true, progress: sampleProgress() })
  assert.equal(waitLine.state, 'waiting')

  assert.equal(progressTrail(pv, 1, false), '2/3')
  assert.equal(progressTrail(progressView(sampleProgress({ done: [], pending: [], steps: 5 })), 1, false), '5 pasos')

  let openState = false
  const react = {
    memo: (fn: any) => fn,
    useId: () => 'wl_id',
    useContext: () => null,
    useState: (init: unknown) => {
      if (init === false) return [openState, (v: boolean) => { openState = v }]
      return [init, () => {}]
    },
    useMemo: (f: () => unknown) => f(),
    useRef: (current: unknown) => ({ current }),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const state = {
    approvals: [],
    runStarts: { cnv_1: 1000 },
    taskProgress: { cnv_1: sampleProgress() },
    control: {},
    macHeld: null,
  }
  const { WorkLine } = load('chat/WorkLine.tsx', {
    react,
    '../api/store.ts': { useStore: (f: any) => f(state) },
    '../api/live-preview.ts': { turnSurface: () => undefined },
    '../components/chat/live.ts': { takenSurface: () => undefined, turnLive: () => undefined },
    '../components/chat/turn.ts': { heardDone: () => '', noteLine: (s: string) => s, showsClock: () => true, showsCount: () => false },
    '../components/chat/work.ts': {
      burstLine: () => '',
      entryState: () => 'done',
      lineEvents: () => [],
      liveLine,
      OWED: new Set(['waiting', 'asked']),
      progressTrail,
      progressView,
      rowLine: () => '',
      rowNote: () => '',
      rowWhy: () => undefined,
      stepRows: () => [],
      stepTook: () => undefined,
      TROUBLED: new Set(['failed', 'blocked']),
      UNSURE: new Set(['unverified']),
      workEntries: () => [],
      workGlance: () => ({ kinds: [], troubles: [], owed: [], dropped: 0 }),
      workSummary: () => ({ text: '', count: 0, trouble: false }),
      workRows: () => ({ shown: [], earlier: 0 }),
      thinkingWords: () => 'chat.pensando',
    },
    '../components/chat/steps.ts': { pendingHandoff: () => undefined },
    '../components/chat/step-kind.ts': { stepKind: () => 'think' },
    '../art/StepArt.tsx': { StepArt: (p: any) => ({ type: 'StepArt', props: p }) },
    '../fmt.ts': { elapsed: () => '12 s' },
    '../i18n/index.ts': { t: (k: string, v?: Record<string, unknown>) => (v?.n !== undefined ? `${k}:${v.n}` : k) },
    '../art/ActionArt.tsx': { ActionArt: (p: any) => ({ type: 'ActionArt', props: p }) },
    '../components/chat/action-art.ts': { actionKind: () => 'think' },
    '../ui/Icon.tsx': { Icon: (p: any) => ({ type: 'Icon', props: p }) },
    './follow.ts': { FollowContext: {} },
    './hooks.ts': { useLiveShown: () => undefined, useNow: () => 13_000, useSteady: (v: unknown) => v },
    './Live.tsx': { LiveView: () => null },
  })

  const view = { saved: [], messages: [], reading: { answer: '', notes: [] }, stopped: false }
  const closedTree = WorkLine({ conversationId: 'cnv_1', view, live: true, retries: 1, names: new Map() })
  assert.ok(closedTree.props.className.includes('live'))
  assert.ok(closedTree.props.className.includes('retrying'))
  const toggleBtn = byClass(closedTree, 'work-line')[0]
  assert.equal(toggleBtn.props.disabled, false, 'drawer can open for TaskProgress even with zero tool events')
  toggleBtn.props.onClick()
  const openTree = WorkLine({ conversationId: 'cnv_1', view, live: true, retries: 1, names: new Map() })
  const drawerNode = all(openTree, (n) => typeof n.type === 'function' && n.props?.pv?.goal === 'Comparar vuelos a Lisboa')[0]
  assert.ok(drawerNode, 'ProgressDrawer renders when opened')
  const drawerEl = drawerNode.type(drawerNode.props)
  // A name on a div with no role is ignored by most screen readers: the block is a group that has one.
  assert.equal(drawerEl.props.role, 'group')
  assert.equal(drawerEl.props['aria-label'], 'chat.progresoObjetivo')
  const drawerText = textOf(drawerEl)
  assert.match(drawerText, /Comparar vuelos a Lisboa/)
  assert.match(drawerText, /Confirmó dos opciones directas/)
  assert.match(drawerText, /Buscó fechas de salida/)
  assert.match(drawerText, /Revisando horarios de vuelta/)
})

// ── 3. Tactile feedback & burst queue in Composer + AnswerArt ─────────────────────────────────────────────

test('AnswerArt confirm acts draw ink-and-wash confirmation and Composer shows burst queue status', () => {
  const { AnswerArt, InkConfirm } = load('art/AnswerArt.tsx', {
    react: { useId: () => ':r1:' },
    './art.css': {},
  })
  for (const act of ['copied', 'saved', 'chosen', 'returned'] as const) {
    const svg = AnswerArt({ act, size: 18 })
    assert.ok(svg.props.className.includes('is-confirm'), act)
    assert.equal(byClass(svg, 'answer-wash-bloom').length, 1, `${act} wash bloom`)
    assert.equal(byClass(svg, 'answer-tick').length, 1, `${act} ink tick`)
  }
  const plainCopy = AnswerArt({ act: 'copy' })
  assert.equal(plainCopy.props.className, 'answer-art')

  const confirm = InkConfirm({ act: 'returned', label: 'Control devuelto' })
  assert.equal(confirm.props.role, 'status')
  assert.match(textOf(confirm), /Control devuelto/)

  const composerCode = read('chat/Composer.tsx')
  assert.match(composerCode, /className="composer-queue"/)
  assert.match(composerCode, /t\('chat\.enColaUnoOMas', \{ n: queuedCount \}\)/)
  assert.match(composerCode, /setSentPulse\(true\)/)
})

// ── 4. Held-control strip (C2 fencing, double-click guard, awaited 409 resync, stale error clear) ────────

test('HeldControlBar blocks concurrent double-clicks, awaits 409 resync before unlock, clears stale errors, and signals onConfirming', async () => {
  const parsed = parseHandoffs([
    sampleHandoff({ surface: 'mac', conversationId: 'cnv_b', controlId: 'mac_2', since: 200 }),
    sampleHandoff({ surface: 'browser', conversationId: 'cnv_a', controlId: 'brw_1', since: 100 }),
    { bad: true },
  ])
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0]!.surface, 'browser')
  assert.equal(readHandoff({ surface: 'browser', conversationId: '' }), undefined)
  assert.equal(defaultReturnMode(sampleHandoff({ reason: 'handoff', canReturn: true })), 'done')
  assert.equal(defaultReturnMode(sampleHandoff({ reason: 'person', canReturn: true, canRelease: true })), 'release')

  const posted: [string, unknown][] = []
  await returnActiveHandoff(
    async <T = unknown>(path: string, body?: unknown): Promise<T> => {
      posted.push([path, body])
      return { ok: true, handoffs: [] } as T
    },
    { surface: 'browser', conversationId: 'cnv a', controlId: 'ctrl_fence_1' },
    'done',
  )
  assert.deepEqual(posted, [['/api/handoffs/browser/cnv%20a/return', { mode: 'done', controlId: 'ctrl_fence_1' }]])

  const slots: any[] = []
  const effects: (() => void)[] = []
  let at = 0
  const react = {
    useRef: (v: unknown) => (slots[at++] ??= { current: v }),
    useState: (init: unknown) => {
      const i = at++
      slots[i] ??= { v: init }
      return [slots[i].v, (val: unknown) => { slots[i].v = typeof val === 'function' ? (val as any)(slots[i].v) : val }]
    },
    useEffect: (f: () => unknown, deps?: unknown[]) => {
      const i = at++
      if (!slots[i] || !deps || deps.some((v, k) => !Object.is(v, slots[i].deps?.[k]))) {
        effects.push(() => {
          slots[i]?.cleanup?.()
          slots[i] = { deps, cleanup: f() }
        })
      }
    },
  }
  const storeState: { handoffs: ActiveHandoff[] } = { handoffs: [] }
  const apiCalls: [string, unknown?][] = []
  let failNext = false
  let releaseResync: (() => void) | null = null
  let resyncResult: ActiveHandoff[] = []
  let scheduledClear: (() => void) | null = null
  const confirmingStates: boolean[] = []

  const { HeldControlBar, handoffLabel } = load(
    'chat/Handoff.tsx',
    {
      react,
      '../api/failed.ts': { ownWords: (_e: unknown, k: string) => k },
      '../api/handoffs.ts': { defaultReturnMode, returnActiveHandoff },
      '../api/notifications.ts': { openTarget: () => {} },
      '../api/platform.ts': { haptic: () => {}, mobileLayout: false, platform: 'desktop' },
      '../api/store.ts': {
        useStore: (f: any) => f(storeState),
        setHandoffs: (list: ActiveHandoff[]) => { storeState.handoffs = list },
        api: () => ({
          post: async (path: string, body: unknown) => {
            apiCalls.push([path, body])
            if (failNext) throw Object.assign(new Error('El control cambió'), { status: 409 })
            return { ok: true, handoffs: [] }
          },
          get: async (path: string) => {
            apiCalls.push([path])
            if (releaseResync) await new Promise<void>((r) => { const prev = releaseResync; releaseResync = () => { prev?.(); r() } })
            return { handoffs: resyncResult }
          },
        }),
      },
      '../art/AnswerArt.tsx': { InkConfirm: (p: any) => ({ type: 'InkConfirm', props: p }) },
      '../components/chat/live.ts': {
        liveSite: () => ({ secure: true }),
        ownSentence: (e: any) => (e?.status === 409 ? e.message : null),
        returnBrowser: async () => {},
        returnMac: async () => {},
        sentence: (s: string) => s,
      },
      '../components/site.ts': { siteLabel: (s: string) => s },
      '../components/approval-words.ts': { visible: (s: string) => s },
      '../i18n/index.ts': { t: (k: string, v?: Record<string, string>) => (v ? `${k}:${Object.values(v).join(',')}` : k) },
      './Live.tsx': { BrowserStage: () => null, MacStage: () => null, canTakeMac: () => true, useLiveRoom: () => undefined, useMacSession: () => ({ session: {}, view: {} }) },
    },
    { window: { setTimeout: (fn: () => void) => { scheduledClear = fn; return 1 }, clearTimeout: () => {} } },
  )

  const renderBar = (props: any) => {
    at = 0
    const tree = HeldControlBar(props)
    for (const ef of effects.splice(0)) ef()
    return tree
  }

  assert.equal(renderBar({ currentConversationId: 'cnv_1' }), null)

  // Rapid double-click before React re-render fires ONLY ONE POST and notifies onConfirming(true -> false).
  const h1 = sampleHandoff({ conversationId: 'cnv_other', controlId: 'ctrl_stale_7', stale: true, site: 'banco.es' })
  assert.equal(handoffLabel(h1), 'chat.controlNavegadorLargoSitio:banco.es')
  storeState.handoffs = [h1]
  const bar = renderBar({ currentConversationId: 'cnv_1', inBitacora: true, onConfirming: (v: boolean) => confirmingStates.push(v) })
  assert.equal(byClass(bar, 'is-stale').length, 1)
  assert.equal(byClass(bar, 'handoff-open').length, 1)
  assert.equal(byClass(bar, 'handoff-release').length, 1)
  const returnBtn = byClass(bar, 'handoff-return')[0]
  returnBtn.props.onClick()
  returnBtn.props.onClick()
  await new Promise((r) => setImmediate(r))
  assert.equal(apiCalls.length, 1, 'synchronous busyRef blocks duplicate POST on rapid double-click')
  assert.deepEqual(apiCalls[0], ['/api/handoffs/browser/cnv_other/return', { mode: 'done', controlId: 'ctrl_stale_7' }])
  assert.deepEqual(confirmingStates, [true], 'keeps Bitácora wrapper mounted while InkConfirm shows')
  const doneBar = renderBar({ currentConversationId: 'cnv_1', inBitacora: true, onConfirming: (v: boolean) => confirmingStates.push(v) })
  assert.equal(byClass(doneBar, 'handoff-bar-done').length, 1, 'shows InkConfirm right after return')

  // 409 error: clears returned immediately, awaits GET /api/handoffs BEFORE releasing busy, and clears stale error once handoffs change.
  failNext = true
  apiCalls.length = 0
  resyncResult = []
  releaseResync = () => {}
  storeState.handoffs = [sampleHandoff({ surface: 'mac', conversationId: 'cnv_m', controlId: 'mac_old', app: 'Mail', reason: 'person' })]
  const conflictBar = renderBar({ currentConversationId: 'cnv_m', onConfirming: (v: boolean) => confirmingStates.push(v) })
  byClass(conflictBar, 'handoff-return')[0].props.onClick()
  await new Promise((r) => setImmediate(r))
  // While GET /api/handoffs is still in flight, a second click MUST be ignored!
  byClass(conflictBar, 'handoff-return')[0].props.onClick()
  assert.equal(apiCalls.filter(([p]) => p.endsWith('/return')).length, 1, 'busy stays locked until 409 resync finishes')
  assert.ok(apiCalls.some(([p]) => p === '/api/handoffs'), 'resyncs /api/handoffs on 409')
  // Finish resync -> storeState.handoffs becomes [] -> render runs useEffect clearing error.
  ;(releaseResync as () => void)()
  releaseResync = null
  await new Promise((r) => setImmediate(r))
  assert.equal(renderBar({ currentConversationId: 'cnv_m' }), null, 'empty after resync')
  // A brand-new future handoff must NEVER show the old 409 error or stale InkConfirm.
  storeState.handoffs = [sampleHandoff({ surface: 'mac', conversationId: 'cnv_new', controlId: 'mac_new', app: 'Safari', reason: 'person' })]
  const freshBar = renderBar({ currentConversationId: 'cnv_new' })
  assert.equal(byClass(freshBar, 'handoff-bar-err').length, 0, 'no stale error leaked onto future handoff')
  assert.equal(byClass(freshBar, 'handoff-bar-confirm').length, 0, 'no stale InkConfirm leaked onto future handoff')
  void scheduledClear
})

// ── 5. Ajustes dismissable & restorable notices (incl. MacGuide on desktop with real healthAct) ───────────

test('splitHealthNotices handles dismiss & restore overrides, burst-dismiss reconciliation avoids flicker, and Trouble passes Quitar through real MacGuide on desktop', () => {
  const { healthHeading, reconcileHealthOverrides, splitHealthNotices } = load('api/today.ts', {
    react: { useCallback: (f: unknown) => f, useEffect: () => {}, useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [v, () => {}] },
    './store': { api: () => ({}), bump: () => {}, useStore: () => 0 },
  })
  const parts = [
    { id: 'provider:openai', label: 'ChatGPT', state: 'error' as const, detail: 'Sin saldo', fix: 'Recarga', aside: false },
    { id: 'provider:venice', label: 'Venice', state: 'degraded' as const, detail: 'Límite', fix: 'Revisa', aside: true },
    { id: 'mac', label: 'Permisos de la Mac', state: 'degraded' as const, detail: 'Falta accesibilidad', fix: 'Abrir', aside: false },
  ]
  const offer = { id: 'embeddings', optionalSetup: true }
  assert.equal(healthHeading([offer]), 'ajustes.memoria')
  assert.equal(healthHeading([offer, { id: 'provider-setup:local' }]), 'ajustes.conQuePiensa')
  assert.equal(healthHeading([offer, parts[2]]), 'ui.algoNoFunciona')
  assert.equal(healthHeading([{ id: 'embeddings' }]), 'ui.algoNoFunciona')
  const dismissed = splitHealthNotices(parts, { 'provider:openai': true, 'provider:venice': false })
  assert.deepEqual(Array.from(dismissed.visible, (p: any) => p.id), ['provider:venice', 'mac'])
  assert.deepEqual(Array.from(dismissed.hidden, (p: any) => p.id), ['provider:openai'])

  // Burst dismiss of A & B: reload #1 returns A aside=true, B aside=false while B is still settling -> B never flickers back!
  const burstOverrides = { 'provider:openai': true, mac: true }
  const afterReload1 = reconcileHealthOverrides(
    burstOverrides,
    [
      { ...parts[0], aside: true },
      { ...parts[2], aside: false },
    ],
    { 'provider:openai': 0, mac: 0 },
  )
  assert.equal(afterReload1['provider:openai'], undefined, 'synced A override dropped')
  assert.equal(afterReload1.mac, true, 'unsynced B override retained across stale reload #1')
  const afterReload2 = reconcileHealthOverrides(
    afterReload1,
    [
      { ...parts[0], aside: true },
      { ...parts[2], aside: true },
    ],
    { 'provider:openai': 0, mac: 0 },
  )
  assert.equal(afterReload2.mac, undefined, 'synced B override dropped after reload #2')

  // Render real Trouble with REAL healthAct('mac', true, ...) + real MacGuide on desktop!
  let asideClicks = 0
  const { MacGuide: RealMacGuide } = load(
    'ajustes/Mac.tsx',
    {
      react: {
        useEffect: () => {},
        useRef: (v: unknown) => ({ current: v }),
        useState: (v: unknown) => {
          // useAccess initializes access with null; return missing-accessibility state so MacGuide renders its active guide.
          if (v === null) return [{ accessibility: false, screenRecording: true }, () => {}]
          return [v, () => {}]
        },
      },
      '../api/platform.ts': { platform: 'desktop' },
      '../api/store.ts': { api: () => ({}), useStore: () => undefined },
      './mac.ts': {
        afarWords: () => '',
        missingPanes: (a: any) => (!a.accessibility ? ['accessibility'] : []),
        paneLine: () => ({ line: 'Falta accesibilidad.', detail: '', act: 'grant' }),
      },
      '../i18n/index.ts': { t: (k: string) => k },
      './acts.ts': { saveSetting: async () => {}, useAct: () => ({ busy: false, failed: '', run: async () => {} }), useLoad: () => ({ data: null, reload: () => {} }) },
      './parts.tsx': { Fail: () => null, Faint: () => null, Line: () => null, Remove: () => null, Switch: () => null, Word: () => null, Words: () => null },
    },
    { window: { faroDesktop: { openPrivacyPane: async () => {} } } },
  )
  const { Trouble } = load(
    'ui/Trouble.tsx',
    {
      '../api/platform.ts': { platform: 'desktop' },
      '../ajustes/acts.ts': { useAct: () => ({ busy: false, failed: '', run: async () => {} }) },
      '../ajustes/Mac.tsx': { MacGuide: RealMacGuide },
      '../components/health.ts': { healthAct },
      '../i18n/index.ts': { t: (k: string) => k },
    },
    { window: { faroDesktop: { openPrivacyPane: async () => {}, tailnetLogin: async () => {} } } },
  )
  const macInAjustes = Trouble({ part: parts[2], onAside: () => { asideClicks++ }, asideLabel: 'Quitar' })
  assert.equal(macInAjustes.type, RealMacGuide, 'real healthAct routes mac on desktop to MacGuide')
  assert.equal(macInAjustes.props.asideLabel, 'Quitar', 'Trouble forwards asideLabel to MacGuide')
  const guideTree = macInAjustes.type(macInAjustes.props)
  assert.equal(byClass(guideTree, 'health-guide').length, 1)
  assert.equal(byClass(guideTree, 'health-do').length, 1)
  const dismissBtn = byClass(guideTree, 'health-aside')[0]
  assert.ok(dismissBtn, 'MacGuide renders dismiss button inside .health-acts')
  assert.equal(textOf(dismissBtn), 'Quitar')
  dismissBtn.props.onClick()
  assert.equal(asideClicks, 1)
})

// ── 6. Editorial Bitácora + Notices (`why` + dismiss) + Incognito privacy + Calm state ────────────────────

test('Bitácora editorial view protects incognito progress, filters stale runs, keeps InkConfirm mounted, and respects calm state', () => {
  const storeState: any = {
    ready: true,
    settings: { userName: 'Ana' },
    approvals: [{ id: 'apr_1', conversationId: 'cnv_1' }],
    asks: [],
    running: { cnv_1: 'agt_1', cnv_incog: 'agt_1' },
    taskProgress: {
      cnv_1: sampleProgress({ currentStep: 'Revisando horarios', steps: 3 }),
      cnv_incog: sampleProgress({ goal: 'Tema privado secreto', currentStep: 'Paso secreto', steps: 2 }),
      cnv_stale: sampleProgress({ status: 'done', currentStep: undefined }),
    },
    handoffs: [sampleHandoff({ conversationId: 'cnv_1' })],
    agents: [{ id: 'agt_1', name: 'Faro', role: 'main', glyph: 'lighthouse', tagline: '', provider: 'p', model: 'm' }],
  }
  const doneList = [
    { id: 'd1', at: '2026-11-22T09:00:00Z', kind: 'action', text: 'Revisó correo' },
    { id: 'd2', at: '2026-11-22T09:10:00Z', kind: 'memory', text: 'Aprendí que prefieres tren', parts: ['m1'] },
    { id: 'd3', at: '2026-11-22T09:20:00Z', kind: 'action', text: 'Guardó factura' },
    { id: 'd4', at: '2026-11-22T09:30:00Z', kind: 'action', text: 'Ordenó agenda' },
    { id: 'd5', at: '2026-11-22T09:40:00Z', kind: 'action', text: 'Preparó borrador' },
    { id: 'd6', at: '2026-11-22T09:50:00Z', kind: 'action', text: 'Consultó clima' },
  ]
  let todayVal: any = {
    agenda: [
      { kind: 'reminder', title: 'Enviar contrato', overdue: true },
      { kind: 'event', title: 'Llamada con diseño', at: '2026-11-22T12:25:00.000Z' },
      { kind: 'event', title: 'Café', at: '2026-11-22T08:00:00.000Z' },
    ],
    done: doneList,
    running: [
      { agentId: 'agt_1', conversationId: 'cnv_1', title: 'Viaje a Lisboa' },
      { agentId: 'agt_1', conversationId: 'cnv_incog' },
      { agentId: 'agt_1', conversationId: 'cnv_stale', title: 'Ya terminó' },
    ],
    brief: { headline: 'Tienes una mañana despejada', weather: '18° claro' },
  }
  let talked = 0
  const said: string[] = []
  const slots: any[] = []
  let at = 0
  const HeldControlBarStub = (p: any) => ({ type: 'HeldControlBar', props: p })
  const mod = load('views/Bitacora.tsx', {
    react: {
      useState: (init: unknown) => {
        const i = at++
        slots[i] ??= { v: init }
        return [slots[i].v, (val: unknown) => { slots[i].v = typeof val === 'function' ? (val as any)(slots[i].v) : val }]
      },
    },
    '../chat/hooks.ts': { useNow: () => Date.parse('2026-11-22T12:00:00.000Z') },
    '../chat/Handoff.tsx': { HeldControlBar: HeldControlBarStub },
    '../api/asks.ts': { pendingNow: () => true },
    '../api/notifications.ts': { openTarget: () => {}, useTold: () => [] },
    '../api/store.ts': { useStore: (f: any) => f(storeState), requestSay: (words: string) => said.push(words) },
    '../api/today.ts': { ...load('api/today.ts', {}), useComing: () => ({ coming: null, failed: false }), useToday: () => ({ today: todayVal, failing: [], failed: false, online: true, retry: () => {}, putAside: () => {} }) },
    '../components/coming.ts': { dayDate: (s: string) => new Date(s), dayLines: () => ({ shown: [], more: 0 }), isTomorrow: () => false },
    '../components/chat/steps.ts': { plainStep },
    '../art/Lighthouse.tsx': { Lighthouse: (p: any) => ({ type: 'Lighthouse', props: p }) },
    '../art/Wash.tsx': { Wash: (p: any) => ({ type: 'Wash', props: p }) },
    '../components/approval-model.ts': { keyedApproval: () => null },
    '../fmt.ts': { clock: () => '12:00', dayMonth: () => '22 nov', weekday: () => 'domingo' },
    '../i18n/index.ts': { t: (k: string, v?: Record<string, unknown>) => (v ? `${k}:${JSON.stringify(v)}` : k) },
    '../ui/Icon.tsx': { Icon: (p: any) => ({ type: 'Icon', props: p }) },
    '../ui/Learned.tsx': { Learned: (p: any) => ({ type: 'Learned', props: p }) },
    '../ui/AskCard.tsx': { AskCard: () => null },
    '../ui/Notices.tsx': { Standing: () => null, Told: () => null },
    '../ui/SafePermission.tsx': { SafePermission: (p: any) => ({ type: 'SafePermission', props: p }) },
    '../ui/Trouble.tsx': { Trouble: () => null },
    '../words.ts': { greeting: () => 'Buenos días', hora: () => 'dia' },
  })

  // activeRunsView drops stale finished runs and keeps incognito subject/step completely private.
  const runs = mod.activeRunsView(todayVal.running, storeState.running, storeState.taskProgress, storeState.agents, true)
  assert.equal(runs.length, 2, 'stale cnv_stale excluded when live store no longer runs it')
  assert.equal(runs[0].title, 'Viaje a Lisboa')
  assert.equal(runs[0].step, 'Revisando horarios')
  assert.equal(runs[1].conversationId, 'cnv_incog')
  assert.equal(runs[1].title, undefined, 'incognito goal never exposed in Bitácora')
  assert.equal(runs[1].step, undefined, 'incognito currentStep never exposed in Bitácora')

  const drawBt = () => {
    at = 0
    return mod.Bitacora({ onTalk: () => { talked++ } })
  }
  const activeTree = drawBt()
  assert.equal(byClass(activeTree, 'bt-glance').length, 1)
  assert.ok(byClass(activeTree, 'bt-jump').length >= 3)
  // The field under the greeting: what she wrote is handed to the conversation (api/store.ts `requestSay`, which
  // drops empty words) and she is taken there; its button alone only takes her.
  let stopped = 0
  byClass(activeTree, 'bt-ask')[0].props.onSubmit({ preventDefault: () => { stopped++ } })
  assert.equal(stopped, 1, 'the page is never submitted as a form')
  assert.equal(talked, 1)
  assert.deepEqual(said, [''])
  assert.equal(byClass(activeTree, 'bt-priority').length, 1)
  assert.equal(byClass(activeTree, 'bt-running').length, 1)
  assert.ok(!textOf(activeTree).includes('Tema privado secreto'), 'incognito goal absent from rendered Bitácora')
  assert.ok(!textOf(activeTree).includes('Paso secreto'), 'incognito step absent from rendered Bitácora')
  assert.equal(byClass(activeTree, 'bt-timeline').length, 1)
  // The day's log has no filter tabs: what repeats is already said once (server/test/he-hecho-hoy.test.ts).
  assert.equal(byClass(activeTree, 'bt-filters').length, 0)
  assert.equal(byClass(activeTree, 'bt-more').length, 1)
  // Her day is the page's own line of hours (DayLine): drawn, it marks what is late, what is near and what is over.
  const dayLine = all(activeTree, (n) => typeof n.type === 'function' && n.type.name === 'DayLine')[0]
  const day = dayLine.type(dayLine.props)
  assert.equal(byClass(day, 'overdue').length, 1)
  assert.equal(byClass(day, 'now').length, 1)
  assert.equal(byClass(day, 'past').length, 1)

  // Returning the last handoff with waiting === 0 keeps HeldControlBar mounted while onConfirming(true).
  const heldNode = all(activeTree, (n) => n.type === HeldControlBarStub)[0]
  heldNode.props.onConfirming(true)
  storeState.approvals = []
  storeState.running = {}
  storeState.handoffs = []
  todayVal = { agenda: [], done: [], running: [] }
  const confirmingTree = drawBt()
  assert.equal(byClass(confirmingTree, 'bt-priority').length, 1, 'priority wrapper stays mounted for InkConfirm')
  assert.equal(all(confirmingTree, (n) => n.type === HeldControlBarStub).length, 1)

  // Once InkConfirm finishes (onConfirming(false)), calm state renders cleanly with no priority wrapper.
  heldNode.props.onConfirming(false)
  const calmTree = drawBt()
  assert.equal(byClass(calmTree, 'bt-priority').length, 0)
  assert.equal(byClass(calmTree, 'bt-jump').length, 0)
  assert.equal(byClass(calmTree, 'bt-timeline').length, 0)
  assert.match(textOf(byClass(calmTree, 'bt-sum')[0]), /ui\.diaEnCalma/)
})

test('Told renders Faro’s why reason and allows dismissing a notice without opening its target', () => {
  const n = readNotice({
    id: 'ntf_1',
    title: 'Tu vuelo bajó de precio',
    body: 'Ahora cuesta 140 € menos',
    why: 'Me pediste avisarte si bajaba de 500 €',
    urgent: true,
    conversationId: 'cnv_1',
    agentId: 'agt_1',
    createdAt: '2026-11-22T10:00:00.000Z',
  })
  assert.ok(n)
  const line = noticeLine(n)!
  assert.equal(line.why, 'Me pediste avisarte si bajaba de 500 €')

  const dup = readNotice({ id: 'ntf_2', title: 'Mismo texto', why: 'Mismo texto', createdAt: '2026-11-22T10:00:00.000Z' })
  assert.equal(noticeLine(dup!)!.why, undefined)

  const dismissed: string[] = []
  const opened: unknown[] = []
  const { Told } = load('ui/Notices.tsx', {
    react: { useEffect: () => {}, useState: (v: unknown) => [v, () => {}] },
    '../api/notifications.ts': {
      allowNotices: async () => {},
      dismissNotice: (id: string) => dismissed.push(id),
      openTap: (tap: unknown) => opened.push(tap),
      setPaused: async () => {},
      useNoticeOffer: () => false,
      useToasts: () => [],
    },
    '../api/store.ts': { holdToasts: () => {}, useStore: () => false },
    '../api/notices/rules.ts': noticeRules,
    '../art/ControlArt.tsx': { ControlArt: (p: any) => ({ type: 'ControlArt', props: p }) },
    '../fmt.ts': { clock: () => '10:00', dayShort: () => '22 nov' },
    '../i18n/index.ts': { t: (k: string, v?: Record<string, string>) => (v?.why ? `Porque: ${v.why}` : k) },
    './Icon.tsx': { Icon: (p: any) => ({ type: 'Icon', props: p }) },
    './Learned.tsx': { Learned: () => null },
  })
  const tree = Told({
    lines: [{ ...line, id: 'ntf_1', at: '2026-11-22T10:00:00.000Z' }],
    onDismiss: (id: string) => dismissed.push(id),
  })
  assert.match(textOf(byClass(tree, 'told-why')[0]), /Me pediste avisarte si bajaba de 500 €/)
  byClass(tree, 'told-dismiss')[0].props.onClick()
  assert.deepEqual(dismissed, ['ntf_1'])
  assert.deepEqual(opened, [], 'dismissing does not navigate away')
})

// ── 7. Sessions active/waiting light pulse, orphan-running guard & incognito privacy ──────────────────────

test('Sessions marks active/waiting sessions, ignores orphan running progress, and hides incognito steps', async () => {
  const pulseState = {
    running: { cnv_live: 'agt_1', cnv_incog: 'agt_1' },
    approvals: [{ conversationId: 'cnv_turn', agentId: 'agt_2' }],
    asks: [],
    handoffs: [],
    control: {},
    macHeld: null,
    taskProgress: {
      cnv_live: sampleProgress({ currentStep: 'Revisando agenda' }),
      cnv_incog: sampleProgress({ currentStep: 'Paso secreto incógnito' }),
      cnv_orphan: sampleProgress({ status: 'running', currentStep: 'Huérfano' }),
      cnv_paused: sampleProgress({ status: 'paused' }),
    },
  }
  const slots: any[] = []
  const effects: (() => void)[] = []
  let at = 0
  const react = {
    useCallback: (f: unknown) => f,
    useRef: (v: unknown) => (slots[at++] ??= { current: v }),
    useState: (init: unknown) => {
      const i = at++
      slots[i] ??= { v: init }
      return [slots[i].v, (val: unknown) => { slots[i].v = typeof val === 'function' ? (val as any)(slots[i].v) : val }]
    },
    useEffect: (f: () => unknown, deps: unknown[]) => {
      const i = at++
      if (!slots[i] || deps.some((v, k) => !Object.is(v, slots[i].deps[k]))) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: f() } })
    },
  }
  const rows = [
    { id: 'cnv_live', agentId: 'agt_1', title: 'Viaje de otoño', updatedAt: new Date().toISOString() },
    { id: 'cnv_incog', agentId: 'agt_1', title: '', incognito: true, updatedAt: new Date().toISOString() },
    { id: 'cnv_turn', agentId: 'agt_1', title: 'Factura pendiente', updatedAt: new Date().toISOString() },
    { id: 'cnv_orphan', agentId: 'agt_1', title: 'Terminada antes', updatedAt: new Date().toISOString() },
  ]
  const state = {
    agents: [{ id: 'agt_1', name: 'Faro', glyph: 'lighthouse', tagline: 'Tu asistente' }],
    versions: { conversation: 0 },
    ...pulseState,
  }
  const { Sessions, sessionStatus, agentStatus } = load(
    'chat/Sessions.tsx',
    {
      react,
      'react-dom': { createPortal: (child: unknown) => child },
      '../api/store.ts': { useStore: (f: any) => f(state), api: () => ({ get: async () => rows }) },
      '../api/failed.ts': { ownWords: (_e: unknown, k: string) => k },
      '../components/inert.ts': { holdInertOutside: () => () => {} },
      '../components/chat/steps.ts': { plainStep },
      '../components/agent-mark.ts': { agentMark: () => 'lighthouse' },
      '../art/Marks.tsx': { Mark: () => null },
      '../fmt.ts': { ago: () => 'hace 2 min' }, './sheet-sections.ts': sheetSectionsModule,
      '../i18n/index.ts': { t: (k: string) => k },
      '../ui/Icon.tsx': { Icon: () => null },
      '../../../shared/plain-title.ts': plain,
    },
    { window: { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} }, document: { body: {}, activeElement: null } },
  )

  assert.equal(sessionStatus('cnv_live', pulseState), 'running')
  assert.equal(sessionStatus('cnv_orphan', pulseState), 'idle', 'orphan taskProgress running does not keep session stuck in running')
  assert.equal(sessionStatus('cnv_turn', pulseState), 'turn')
  assert.equal(sessionStatus('cnv_paused', pulseState), 'turn')
  assert.equal(agentStatus('agt_1', pulseState), 'running')
  assert.equal(agentStatus('agt_2', pulseState), 'turn')
  assert.equal(agentStatus('agt_3', pulseState), 'idle')

  const draw = () => {
    at = 0
    const tree = Sessions({ agent: { id: 'agt_1' }, current: 'cnv_live', onAgent() {}, onOpen() {}, onNew() {}, onNewIncognito() {}, onDeleted() {}, onClose() {} })
    for (const ef of effects.splice(0)) ef()
    return tree
  }
  draw()
  await new Promise<void>((resolve) => setImmediate(resolve))
  const tree = draw()
  assert.equal(byClass(tree, 'is-live').length, 2, 'live normal and live incognito rows have .is-live')
  assert.equal(byClass(tree, 'is-turn').length, 1, 'waiting session row has .is-turn (Solo Faro has no separate agent picker)')
  assert.ok(byClass(tree, 'sheet-name').some((n) => textOf(n) === 'Viaje de otoño'), '.sheet-name keeps pure title text')
  assert.ok(byClass(tree, 'sheet-sub').some((n) => textOf(n).includes('Revisando agenda')), 'normal running session shows currentStep')
  assert.ok(!textOf(tree).includes('Paso secreto incógnito'), 'incognito session never leaks currentStep in sheet')
})

// ── 8. Reduced motion, still and away ──────────────────────────────────────────────────────────────────────

test('the confirmation art and the Bitácora keep their still and away rules', () => {
  const art = read('art/art.css')
  assert.match(art, /:root\[data-still\] \.answer-art\.is-confirm \.answer-wash-bloom/)
  assert.match(art, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.answer-art\.is-confirm \.answer-tick/)

  const bt = read('styles/bitacora.css')
  assert.match(bt, /:root\[data-away\] \.bt-jump-dot/)
  assert.match(bt, /\.done\.bt-timeline::before/)
  assert.match(bt, /\.bt-weather \{[^}]*color: var\(--ink\);/)
  assert.match(bt, /\.day \.past time \{[^}]*color: var\(--ink-soft\);/)
  assert.doesNotMatch(bt, /\.day \.past time \{[^}]*opacity:/)
})

test('the trunk retries a temporary outage and a deleted branch cannot return through a delayed older page', async () => {
  const first = { id: 'kept', seq: 20, conversationId: 'trunk' }
  const deleted = { id: 'gone', seq: 10, conversationId: 'old' }
  const snapshot = { trunkId: 'trunk', branches: [{ id: 'old' }], messages: [first], hasMore: true }
  let page: any = snapshot
  let tries = 0
  let retry: (() => Promise<void>) | undefined
  let effect: (() => () => void) | undefined
  let notify: (event: object) => void = () => {}
  let olderSignal: AbortSignal | undefined
  let resolveOlder!: (page: typeof snapshot) => void
  const older = new Promise<typeof snapshot>(resolve => { resolveOlder = resolve })
  const client = {
    get: async (path: string, signal: AbortSignal) => {
      if (path.includes('?before=')) { olderSignal = signal; return older }
      if (++tries === 1) throw Object.assign(new Error('temporarily offline'), { status: 503 })
      return snapshot
    },
    on: (fn: typeof notify) => { notify = fn; return () => {} },
  }
  const { useTrunk } = load('chat/useTrunk.ts', {
    react: {
      useMemo: () => undefined, useCallback: (fn: unknown) => fn, useRef: (current: unknown) => ({ current }),
      useState: (initial: unknown) => initial === false ? [false, () => {}] : [page, (update: any) => { page = typeof update === 'function' ? update(page) : update }],
      useEffect: (fn: typeof effect) => { effect = fn },
    },
    '../api/store.ts': { api: () => client, getState: () => ({ messages: {} }), leftBehind: () => false, useStore: (select: (s: object) => unknown) => select({ conn: 'online', connectionEpoch: 1, messages: {} }) },
    '../components/chat/trunk.ts': trunkModule,
  }, { setTimeout: (fn: () => Promise<void>, ms: number) => { if (ms === 1000) retry = fn; return 1 }, clearTimeout: () => {} })
  const trunk = useTrunk(true, 'trunk', true)
  const off = effect!()
  try {
    await new Promise(r => setImmediate(r))
    assert.ok(retry)
    await retry()
    assert.equal(tries, 2)
    const pending = trunk.earlier()
    notify({ type: 'conversation.updated', deleted: 'old' })
    assert.ok(olderSignal?.aborted)
    resolveOlder({ ...snapshot, messages: [deleted] })
    await pending
    assert.deepEqual(Array.from(page.messages, (m: any) => m.id), ['kept'])
  } finally { off() }
})
