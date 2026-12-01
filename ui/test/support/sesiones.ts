import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as plain from '../../../shared/plain-title.ts'
import type { TaskProgress } from '../../../shared/task-progress.ts'
import * as sheetSectionsModule from '../../src/chat/sheet-sections.ts'

/*
 * The sheet of sessions (chat/Sessions.tsx) drawn by its own code with the interface's own words: what each session
 * says about itself («Te toca», «En marcha»), from what the app knows (who runs, what waits for her, how each task
 * stands). React's hooks are stand-ins that keep their state between two draws; nothing else is replaced but the
 * server's answer (the list of sessions) and the store.
 */

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8')

export interface Row {
  id: string
  title: string
  progress?: TaskProgress
}

export interface Pulse {
  running?: Record<string, string>
  approvals?: { conversationId?: string | null; agentId?: string | null }[]
  taskProgress?: Record<string, TaskProgress>
}

const AGENT = { id: 'agt_1', name: 'Faro', glyph: 'lighthouse', tagline: '' }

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

const hasClass = (n: any, cls: string) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls)

const textOf = (node: any): string =>
  node == null || typeof node === 'boolean'
    ? ''
    : typeof node === 'string' || typeof node === 'number'
      ? String(node)
      : Array.isArray(node)
        ? node.map(textOf).join('')
        : textOf(node.props?.children)

/** The module's own exports, with the stand-ins for what is not under test. */
export async function openSessions(pulse: Pulse, rows: Row[]) {
  const { t } = await import('../../src/i18n/index.ts')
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
  const state = { agents: [AGENT], versions: { conversation: 0 }, approvals: [], asks: [], handoffs: [], control: {}, macHeld: null, running: {}, taskProgress: {}, ...pulse }
  const module = { exports: {} as any }
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  const dependencies: Record<string, unknown> = {
    react,
    'react-dom': { createPortal: (child: unknown) => child },
    '../api/store.ts': { useStore: (f: any) => f(state), api: () => ({ get: async () => rows.map((r) => ({ id: r.id, agentId: AGENT.id, title: r.title, updatedAt: new Date().toISOString(), ...(r.progress ? { taskProgress: r.progress } : {}) })) }) },
    '../api/failed.ts': { ownWords: (_e: unknown, k: string) => k },
    '../components/inert.ts': { holdInertOutside: () => () => {} },
    '../components/agent-mark.ts': { agentMark: () => 'lighthouse' },
    '../art/Marks.tsx': { Mark: () => null },
    '../fmt.ts': { ago: () => 'hace 2 min' }, './sheet-sections.ts': sheetSectionsModule,
    '../i18n/index.ts': { t },
    '../ui/Icon.tsx': { Icon: () => null },
    '../../../shared/plain-title.ts': plain,
  }
  const code = transformSync(read('chat/Sessions.tsx'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  runInNewContext(code, {
    module,
    exports: module.exports,
    AbortController,
    Date,
    Promise,
    setTimeout,
    clearTimeout,
    window: { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} },
    document: { body: {}, activeElement: null },
    require: (name: string) => (name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : (dependencies[name] ?? {})),
  })
  const { Sessions, sessionStatus, agentStatus } = module.exports
  const draw = () => {
    at = 0
    const tree = Sessions({ agent: AGENT, current: undefined, onAgent() {}, onOpen() {}, onNew() {}, onNewIncognito() {}, onDeleted() {}, onClose() {} })
    for (const ef of effects.splice(0)) ef()
    return tree
  }
  draw()
  await new Promise<void>((resolve) => setImmediate(resolve))
  const tree = draw()
  const rowsOf = all(tree, (n) => hasClass(n, 'sheet-row'))
  /** What each session of the list says about itself, by its title: the words of its state, or nothing. */
  const said = Object.fromEntries(rowsOf.map((row) => [textOf(all(row, (n) => hasClass(n, 'sheet-name'))[0]), all(row, (n) => hasClass(n, 'sheet-state')).map(textOf)]))
  const listed = rows.map((r) => ({ id: r.id, agentId: AGENT.id, title: r.title, updatedAt: '' }))
  return { said, sessionStatus: (id: string) => sessionStatus(id, state), agentStatus: () => agentStatus(AGENT.id, state, listed) }
}
