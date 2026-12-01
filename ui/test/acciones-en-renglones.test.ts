// What Faro does in a turn, drawn line by line (chat/WorkLine.tsx): while it works each step has a line of its own on
// its small tile; the one under way paints itself there, moving, with a thread of light under its words and no tick
// yet; between steps a line under them says what it is doing in its head, with the light going over the words; once
// done, the lines fold into one that says what it did. The real line, its real steps and words; invented messages.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as work from '../src/components/chat/work.ts'
import * as steps from '../src/components/chat/steps.ts'
import * as stepKindModule from '../src/components/chat/step-kind.ts'
import * as actionArt from '../src/components/chat/action-art.ts'
import { readStretch } from '../src/components/chat/thread.ts'
import { t as say } from '../src/i18n/index.ts'

const SINCE = 1_000_000
let now = SINCE

function load() {
  const jsx = (type: unknown, props: any) => ({ type, props })
  const react = {
    memo: (f: unknown) => f,
    useState: (value: unknown) => [value, () => {}],
    useContext: () => undefined,
    useId: () => 'work',
    useRef: (current: unknown) => ({ current }),
    useMemo: (f: () => unknown) => f(),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const state = { approvals: [], runStarts: { c: SINCE }, taskProgress: {}, control: {}, macHeld: null }
  const dependencies: Record<string, unknown> = {
    '../api/store.ts': { useStore: (f: any) => f(state) },
    '../api/live-preview.ts': { turnSurface: () => undefined },
    '../components/chat/live.ts': { takenSurface: () => undefined, turnLive: () => undefined },
    '../components/chat/turn.ts': { heardDone: () => '', noteLine: (s: string) => s, showsClock: (ms: number) => ms >= 10_000, showsCount: (n: number) => n >= 3 },
    '../components/chat/work.ts': work,
    '../components/chat/steps.ts': { ...steps, pendingHandoff: () => undefined },
    '../components/chat/step-kind.ts': stepKindModule,
    '../components/chat/action-art.ts': actionArt,
    '../fmt.ts': { elapsed: (ms: number) => `${Math.round(ms / 1000)} s` },
    '../i18n/index.ts': { t: (k: string, v?: Record<string, unknown>) => (v?.n !== undefined ? `${k}:${v.n}` : k) },
    '../art/ActionArt.tsx': { ActionArt: (p: any) => ({ type: 'ActionArt', props: p }) },
    '../art/StepArt.tsx': { StepArt: (p: any) => ({ type: 'StepArt', props: p }) },
    '../ui/Icon.tsx': { Icon: (p: any) => ({ type: 'Icon', props: p }) },
    './follow.ts': { FollowContext: {} },
    './hooks.ts': { useNow: () => now, useSteady: (v: unknown) => v, useLiveShown: () => undefined },
    './Live.tsx': { LiveView: () => null },
  }
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/chat/WorkLine.tsx', import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => (name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : dependencies[name] ?? {}) })
  return module.exports.WorkLine as (props: any) => any
}
const WorkLine = load()

/** The tree with every component of the line drawn out (its art stays a marker). */
function deep(node: any): any {
  if (Array.isArray(node)) return node.map(deep)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return deep(node.type(node.props))
  return { ...node, props: { ...node.props, children: deep(node.props?.children) } }
}
function every(node: any, pick: (n: any) => boolean, out: any[] = []): any[] {
  if (Array.isArray(node)) node.forEach((n) => every(n, pick, out))
  else if (node && typeof node === 'object') {
    if (pick(node)) out.push(node)
    every(node.props?.children, pick, out)
  }
  return out
}
const cls = (name: string) => (n: any) => typeof n.props?.className === 'string' && n.props.className.split(' ').includes(name)
const textOf = (node: any): string => (Array.isArray(node) ? node.map(textOf).join('') : node && typeof node === 'object' ? textOf(node.props?.children) : node === undefined || node === null || node === false ? '' : String(node))

let seq = 0
const at = new Date(SINCE).toISOString()
const call = (name: string, args: Record<string, unknown>) => ({ id: `m${++seq}`, seq, conversationId: 'c', role: 'assistant', content: '', reasoning: '', source: 'agent', hidden: false, createdAt: at, toolCalls: [{ id: `k${seq}`, name, arguments: JSON.stringify(args) }] })
const result = (of: any, content: string, over: Record<string, unknown> = {}) => ({ id: `m${++seq}`, seq, conversationId: 'c', role: 'tool', content, reasoning: '', source: 'tool', hidden: false, createdAt: at, toolCallId: of.toolCalls[0].id, toolName: of.toolCalls[0].name, ...over })
const draw = (messages: any[], live: boolean, answer = '') => deep(WorkLine({ conversationId: 'c', view: readStretch({ messages } as any, 'c', { live, draft: live ? { text: answer, tools: [] } : undefined }), live, names: new Map() }))

test('a step under way has a line of its own, painting itself on its tile with a thread of light, among the ones done', () => {
  now = SINCE + 4_000
  const search = call('web_search', { query: 'faros visitables' })
  const page = call('web_fetch', { url: 'https://revistaatlas.example/faros' })
  const tree = draw([search, result(search, '- Faros — https://revistaatlas.example/faros'), page], true)
  const list = every(tree, cls('work-rows'))
  assert.equal(list.length, 1, 'its lines are in sight while it works')
  const lines = every(list[0], cls('ws'))
  assert.deepEqual(lines.map((l: any) => l.props['data-state']), ['done', 'running'])
  const [done, running] = lines
  // Done: its small drawing and a tick. Under way: its moving painting, the thread of light, and no tick yet.
  assert.equal(every(done, (n) => n.type === 'StepArt').length, 1)
  assert.equal(every(done, (n) => n.type === 'Icon' && n.props.name === 'check').length, 1)
  assert.equal(every(running, (n) => n.type === 'ActionArt').length, 1)
  assert.equal(every(running, cls('ws-bar')).length, 1)
  assert.equal(every(running, (n) => n.type === 'Icon' && n.props.name === 'check').length, 0)
  assert.match(textOf(running), /revistaatlas\.example/)
  // The step under way is said by its own line: no line under the list then, though a screen reader still hears it.
  assert.equal(every(tree, cls('work-line')).length, 0)
  assert.match(textOf(every(tree, (n) => n.props?.role === 'status')[0]), /revistaatlas\.example/)
})

test('between steps the line under them says what it is doing in its head, with the light going over the words', () => {
  const search = call('web_search', { query: 'faros visitables' })
  const messages = [search, result(search, '- Faros — https://revistaatlas.example/faros')]
  now = SINCE + 3_000
  const after = draw(messages, true)
  assert.equal(every(after, cls('work-rows')).length, 1, 'what it did stays in sight')
  const line = every(after, cls('work-line'))[0]
  assert.ok(line, 'the line under them speaks')
  assert.equal(every(line, cls('wave')).length, 1, 'the light goes over its words')
  assert.equal(textOf(every(line, cls('sr'))[0]), say('chat.preparandoRespuesta'), 'a screen reader hears them whole')
  assert.equal(every(line, (n) => n.type === 'ActionArt' && n.props.kind === 'think').length, 1, 'beside the small lighthouse')
  // Before any step, its words follow how long it has been.
  now = SINCE + 500
  assert.equal(textOf(every(every(draw([], true), cls('work-line'))[0], cls('sr'))[0]), say('chat.leyendoTuMensaje'))
  now = SINCE + 3_000
  assert.equal(textOf(every(every(draw([], true), cls('work-line'))[0], cls('sr'))[0]), say('chat.pensando'))
})

test('a long task keeps its newest lines in sight, and the ones before are one tap away', () => {
  now = SINCE + 4_000
  const messages: any[] = []
  for (const q of ['a', 'b', 'c', 'd', 'e', 'f']) {
    const c = call(q === 'c' ? 'memory_search' : 'web_search', { query: `faro ${q}` })
    messages.push(c, result(c, 'ok'))
    const p = call('web_fetch', { url: `https://${q}.example/x` })
    messages.push(p, result(p, `# ${q}\nhttps://${q}.example/x\n\ntexto`))
  }
  const tree = draw(messages, true)
  const list = every(tree, cls('work-rows'))[0]
  assert.equal(every(list, cls('ws')).filter((l: any) => l.props['data-state']).length, 5)
  const earlier = every(list, cls('ws-earlier'))[0]
  assert.ok(earlier && typeof earlier.props.onClick === 'function', 'the earlier ones open with a tap')
  assert.equal(textOf(earlier), 'chat.pasosAntes:7')
})

test('once done, the lines fold into one that says what it did, its kinds as small drawings', () => {
  const search = call('web_search', { query: 'faros visitables' })
  const tree = draw([search, result(search, '- Faros — https://revistaatlas.example/faros')], false)
  assert.equal(every(tree, cls('work-rows')).length, 0)
  const line = every(tree, cls('work-line'))[0]
  assert.ok(line)
  assert.equal(every(line, cls('work-kinds')).length, 1)
  assert.equal(every(line, cls('wave')).length, 0, 'done, its words are still')
  assert.match(textOf(line), /faros visitables/)
})

test('a step whose result could not be confirmed is said quietly: neither a tick nor the warning of what did not come out', () => {
  now = SINCE + 4_000
  const click = call('browser_click', { ref: 'e12', para_que: 'abrir los horarios' })
  // As tools/browser.ts says it when the page still loads after the click: for the model, not for her.
  const unsure = result(click, 'No pude confirmar el resultado de este paso. Ahora en: Horarios — https://faro.example/horarios\n\nLa página todavía carga.', { outcome: 'unverified' })
  const read = call('web_fetch', { url: 'https://faro.example/horarios' })
  const live = draw([click, unsure, read], true)
  const line = every(every(live, cls('work-rows'))[0], (n) => n.props?.['data-state'] === 'unverified')[0]
  assert.ok(line, 'it has its line')
  assert.ok(line.props.className.split(' ').includes('unsure'))
  assert.equal(every(line, cls('ws-why')).length, 0, 'no reason in the warning ink')
  assert.equal(every(line, (n) => n.type === 'Icon' && n.props.name === 'check').length, 0, 'never drawn as done')
  assert.equal(every(line, cls('off')).length, 0)
  assert.equal(every(line, cls('unsure')).filter((n: any) => n.props.className.includes('ws-mark')).length, 1, 'its own quiet mark')
  assert.doesNotMatch(textOf(line), /No pude confirmar/, 'the words for the model are not shown')
  assert.match(textOf(line), new RegExp(say('chat.sinConfirmar')))
  // Once done it is not listed with what did not come out, and the line is not in trouble.
  const done = draw([click, unsure], false)
  assert.equal(every(done, cls('work-failed')).length, 0)
  assert.ok(!done.props.className.split(' ').includes('trouble'))
})
