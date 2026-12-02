// What Faro does in a turn, in one line (chat/WorkLine.tsx): while it works, only what it does now, painted on its
// small tile and moving, with a thread of light under its words; between steps, the small lighthouse and what it is
// doing in its head, with the light going over the words; once done, one sentence that says what it did. Every step,
// what did not come out said quietly, is behind the line. The real line, its real steps and words; invented messages.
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
let opened = false

function load() {
  const jsx = (type: unknown, props: any) => ({ type, props })
  const react = {
    memo: (f: unknown) => f,
    // Its steps open or folded, as the test says (the only state that starts false).
    useState: (value: unknown) => [value === false ? opened : value, () => {}],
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

const lineOf = (tree: any) => every(tree, cls('work-line'))

test('while it works, the line is only what it does now: its painting on its tile, its words and a thread of light', () => {
  now = SINCE + 4_000
  const search = call('web_search', { query: 'faros visitables' })
  const page = call('web_fetch', { url: 'https://revistaatlas.example/faros' })
  const tree = draw([search, result(search, '- Faros — https://revistaatlas.example/faros'), page], true)
  // Nothing piles up: no line for each step done, no list under it.
  assert.equal(every(tree, cls('ws')).length, 0)
  const lines = lineOf(tree)
  assert.equal(lines.length, 1)
  const [line] = lines
  const tile = every(line, cls('work-tile'))[0]
  assert.ok(tile, 'what it does now is on its tile')
  assert.deepEqual(every(tile, (n) => n.type === 'ActionArt').map((n: any) => n.props.kind), ['read'], 'reading a page: the page turning')
  assert.match(textOf(line), /revistaatlas\.example/)
  assert.equal(every(line, cls('ws-bar')).length, 1, 'a thread of light under its words')
  assert.equal(every(line, cls('wave')).length, 0, 'the words of a step stay still; the light runs under them')
  assert.equal(every(line, (n) => n.type === 'StepArt' || (n.type === 'Icon' && n.props.name === 'check')).length, 0)
  // A screen reader hears the step too.
  assert.match(textOf(every(tree, (n) => n.props?.role === 'status')[0]), /revistaatlas\.example/)
})

test('between steps, the line is the small lighthouse and what it is doing in its head, with the light going over the words', () => {
  const search = call('web_search', { query: 'faros visitables' })
  now = SINCE + 3_000
  const after = draw([search, result(search, '- Faros — https://revistaatlas.example/faros')], true)
  assert.equal(every(after, cls('ws')).length, 0)
  const [line] = lineOf(after)
  assert.ok(line)
  assert.equal(every(line, cls('wave')).length, 1)
  assert.equal(textOf(every(line, cls('sr'))[0]), say('chat.preparandoRespuesta'), 'a screen reader hears the words whole')
  assert.deepEqual(every(line, (n) => n.type === 'ActionArt').map((n: any) => n.props.kind), ['think'])
  assert.equal(every(line, cls('work-tile')).length, 0)
  now = SINCE + 500
  assert.equal(textOf(every(lineOf(draw([], true))[0], cls('sr'))[0]), say('chat.leyendoTuMensaje'))
  now = SINCE + 3_000
  assert.equal(textOf(every(lineOf(draw([], true))[0], cls('sr'))[0]), say('chat.pensando'))
})

test('a long task is still one line, saying how many steps so far', () => {
  now = SINCE + 4_000
  const messages: any[] = []
  for (const q of ['a', 'b', 'c', 'd', 'e', 'f']) {
    const c = call(q === 'c' ? 'memory_search' : 'web_search', { query: `faro ${q}` })
    messages.push(c, result(c, 'ok'))
    const p = call('web_fetch', { url: `https://${q}.example/x` })
    messages.push(p, result(p, `# ${q}\nhttps://${q}.example/x\n\ntexto`))
  }
  messages.push(call('web_fetch', { url: 'https://g.example/x' }))
  const tree = draw(messages, true)
  assert.equal(every(tree, cls('ws')).length, 0)
  const [line] = lineOf(tree)
  assert.match(textOf(line), /g\.example/)
  assert.match(textOf(line), new RegExp(say('chat.nPasos', { n: 13 })))
})

test('once done, the line is one sentence with its kinds as small drawings, and nothing in red under it', () => {
  const search = call('web_search', { query: 'faros visitables' })
  const page = call('web_fetch', { url: 'https://faro.example/caido' })
  const tree = draw([search, result(search, '- Faros — https://revistaatlas.example/faros'), page, result(page, 'Error: Falta «efecto»: di qué hace de verdad este paso.')], false)
  assert.equal(every(tree, cls('ws')).length, 0, 'no step under the line')
  const [line] = lineOf(tree)
  assert.equal(every(line, cls('work-kinds')).length, 1)
  assert.equal(every(line, cls('wave')).length, 0, 'done, its words are still')
  assert.match(textOf(line), /faros visitables/)
  assert.doesNotMatch(textOf(tree), /Falta «efecto»/, 'the words for the model never reach her')
})

test('behind the line, a step that did not come out or could not be confirmed is said quietly, its reason on hover', () => {
  opened = true
  try {
    const page = call('web_fetch', { url: 'https://faro.example/caido' })
    const click = call('browser_click', { ref: 'e12', para_que: 'abrir los horarios' })
    const tree = draw([
      page, result(page, 'Error: Falta «efecto»: di qué hace de verdad este paso.'),
      click, result(click, 'No pude confirmar el resultado de este paso. Ahora en: Horarios — https://faro.example/horarios\n\nLa página todavía carga.', { outcome: 'unverified' }),
    ], false)
    const steps = every(tree, cls('ws'))
    assert.deepEqual(steps.map((n: any) => n.props['data-state']), ['failed', 'unverified'])
    const [failed, unsure] = steps
    assert.ok(failed.props.className.split(' ').includes('off'))
    assert.equal(every(failed, cls('ws-mark')).filter((n: any) => n.props.className.includes('off')).length, 1, 'its own quiet mark')
    assert.match(textOf(failed), new RegExp(say('chat.lineFailed')))
    assert.doesNotMatch(textOf(failed), /Falta «efecto»/, 'its reason is not in the line')
    assert.match(failed.props.title ?? '', /Falta «efecto»/, 'it is there on hover')
    assert.ok(unsure.props.className.split(' ').includes('unsure'))
    assert.match(textOf(unsure), new RegExp(say('chat.sinConfirmar')))
    assert.doesNotMatch(textOf(unsure), /No pude confirmar/)
    for (const step of steps) assert.equal(every(step, (n) => n.type === 'Icon' && n.props.name === 'check').length, 0, 'never drawn as done')
  } finally {
    opened = false
  }
})
