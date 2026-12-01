import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as merging from '../src/api/messages-merge.ts'
import * as plain from '../../shared/plain-title.ts'
import * as sheetSectionsModule from '../src/chat/sheet-sections.ts'

/*
 * Her name for a session (server/src/agents/titles.ts): the sessions sheet lets her rename one in its own line, with a
 * small pencil beside the cross that deletes it (not on an incognito one, which shows no name), saves it with the
 * route her paired phone can call too, and gives it back on Esc without closing the sheet. A new title from anywhere
 * (Faro's short one, her name on another screen) reaches this screen as conversation.updated: the sheet and the name
 * at the top of the chat read it again. The real modules run; only React and the network are stand-ins.
 */

function load(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  runInNewContext(code, { module, exports: module.exports, AbortController, Date, setTimeout, clearTimeout, require: (name: string) => (name === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : dependencies[name] ?? {}), ...globals })
  return module.exports
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Every node of a drawn tree that passes `test`. */
function all(node: any, test: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) all(child, test, out)
    return out
  }
  if (test(node)) out.push(node)
  for (const child of [node.props?.children].flat(Infinity)) all(child, test, out)
  return out
}
const byClass = (tree: any, name: string) => all(tree, (n) => typeof n.props?.className === 'string' && n.props.className.split(' ').includes(name))
const text = (node: any): string => (node == null || typeof node === 'boolean' ? '' : typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(text).join('') : text(node.props?.children))

function sheet(patch: (url: string, body: any) => Promise<any>) {
  const slots: any[] = []
  const effects: (() => void)[] = []
  let at = 0
  const react = {
    useCallback: (f: unknown) => f,
    useRef: (value: unknown) => (slots[at++] ??= { current: value }),
    useState: (initial: unknown) => {
      const n = at++
      slots[n] ??= { value: initial }
      return [slots[n].value, (value: unknown) => { slots[n].value = typeof value === 'function' ? (value as (v: unknown) => unknown)(slots[n].value) : value }]
    },
    useEffect: (f: () => unknown, deps: unknown[]) => {
      const n = at++
      if (!slots[n] || deps.some((v, i) => !Object.is(v, slots[n].deps[i]))) effects.push(() => { slots[n]?.cleanup?.(); slots[n] = { deps, cleanup: f() } })
    },
  }
  const rows = [
    { id: 'cnv_a', agentId: 'agt', title: 'Quiero ir a Madrid en marzo, ¿me buscas…', updatedAt: new Date().toISOString() },
    { id: 'cnv_b', agentId: 'agt', title: '', incognito: true, updatedAt: new Date().toISOString() },
  ]
  const state = { agents: [], versions: { conversation: 0 } }
  const keys: ((e: any) => void)[] = []
  const closed: string[] = []
  const { Sessions } = load('chat/Sessions.tsx', {
    react,
    'react-dom': { createPortal: (child: unknown) => child },
    '../api/store.ts': { useStore: (f: any) => f(state), api: () => ({ get: async () => rows, patch }) },
    '../api/failed.ts': { ownWords: (_e: unknown, key: string) => key },
    '../i18n/index.ts': { t: (key: string, v?: Record<string, string>) => (v?.title !== undefined ? `${key}:${v.title}` : key) },
    '../fmt.ts': { ago: () => '' }, './sheet-sections.ts': sheetSectionsModule,
    '../components/inert.ts': { holdInertOutside: () => () => {} },
    '../../../shared/plain-title.ts': plain,
  }, { window: { setTimeout, clearTimeout, addEventListener: (type: string, f: any) => type === 'keydown' && keys.push(f), removeEventListener() {} }, document: { body: {}, activeElement: null } })
  const props = { agent: { id: 'agt' }, current: 'cnv_a', onClose: () => closed.push('closed') }
  // The sheet's layer and panel, as React would attach them before its effects run.
  const element = { focus() {}, querySelector: () => null, contains: () => true }
  const draw = () => {
    at = 0
    const tree = Sessions(props)
    for (const n of all(tree, (x) => !!x.props?.ref)) n.props.ref.current ??= element
    for (const effect of effects.splice(0)) effect()
    return tree
  }
  return { draw, keys, closed }
}

test('the sessions sheet renames a session in its own line, with the route a phone can call too', async () => {
  const calls: [string, any][] = []
  const { draw } = sheet(async (url, body) => {
    calls.push([url, body])
    return { id: 'cnv_a', title: 'Escapada a Madrid' }
  })
  draw()
  await settle()
  let tree = draw()
  // A pencil for the session with a name; none for the incognito one, which shows none.
  const pencils = byClass(tree, 'sheet-ren')
  assert.equal(pencils.length, 1)
  assert.equal(pencils[0].props['aria-label'], 'chat.renombrarSesionTitulo:Quiero ir a Madrid en marzo, ¿me buscas…')
  assert.equal(pencils[0].props.children.props.name, 'pencil')
  pencils[0].props.onClick()
  tree = draw()
  const box = byClass(tree, 'sheet-rename-box')[0]
  assert.equal(box.props.value, 'Quiero ir a Madrid en marzo, ¿me buscas…', 'it starts from the name it has')
  assert.equal(box.props.maxLength, 80)
  assert.equal(box.props['aria-label'], 'chat.nombreDeLaSesion')
  box.props.onChange({ target: { value: '  Escapada a Madrid ' } })
  tree = draw()
  all(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  tree = draw()
  assert.equal(JSON.stringify(calls), JSON.stringify([['/api/conversations/cnv_a', { title: 'Escapada a Madrid' }]]), 'trimmed, to its route')
  assert.equal(byClass(tree, 'sheet-rename-box').length, 0, 'back to the list')
  assert.ok(byClass(tree, 'sheet-name').some((n) => text(n) === 'Escapada a Madrid'), 'the new name in its line')
})

test('Esc gives the name back without closing the sheet; a failed save says so and keeps what she typed', async () => {
  let fail = true
  const { draw, keys, closed } = sheet(async () => {
    if (fail) throw new Error('offline')
    return { id: 'cnv_a', title: 'Cena' }
  })
  draw()
  await settle()
  byClass(draw(), 'sheet-ren')[0].props.onClick()
  let tree = draw()
  let box = byClass(tree, 'sheet-rename-box')[0]
  box.props.onChange({ target: { value: 'Cena del sábado' } })
  tree = draw()
  all(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  tree = draw()
  assert.ok(all(tree, (n) => n.props?.role === 'alert').some((n) => text(n) === 'chat.noPudeRenombrarla'))
  box = byClass(tree, 'sheet-rename-box')[0]
  assert.equal(box.props.value, 'Cena del sábado', 'what she typed stays')
  // Esc in the box: the sheet's own Esc lets it be, and the box gives the old name back.
  const target = { classList: { contains: (c: string) => c === 'sheet-rename-box' }, value: 'Cena del sábado' }
  for (const key of keys) key({ key: 'Escape', target, preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(closed, [], 'the sheet stays open')
  let stopped = false
  box.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation: () => (stopped = true) })
  tree = draw()
  assert.ok(stopped)
  assert.equal(byClass(tree, 'sheet-rename-box').length, 0)
  assert.ok(byClass(tree, 'sheet-name').some((n) => text(n) === 'Quiero ir a Madrid en marzo, ¿me buscas…'), 'the old name is back')
  // Elsewhere, Esc still closes the sheet.
  for (const key of keys) key({ key: 'Escape', target: { classList: { contains: () => false } }, preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(closed, ['closed'])
  // An empty name is not sent.
  fail = false
  byClass(draw(), 'sheet-ren')[0].props.onClick()
  tree = draw()
  byClass(tree, 'sheet-rename-box')[0].props.onChange({ target: { value: '   ' } })
  tree = draw()
  assert.equal(all(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)
})

test('a new title from anywhere reaches this screen: the sheet and the name at the top read it again', () => {
  let event: (e: any) => void = () => {}
  const noop = () => {}
  const store = load('api/store.ts', {
    react: { useRef: (current: unknown) => ({ current }), useSyncExternalStore: () => undefined },
    './motion': { rafCoalesce: (f: any) => Object.assign(f, { cancel: noop, flush: noop }) },
    './messages-merge': merging,
    './drafts.ts': { releaseUnsent: noop, forgetConversationDrafts: noop },
    './notifications': { handleNoticeEvent: noop },
    './asks': { onAskEvent: noop },
    './platform': { haptic: noop },
    '../../../shared/vault-chat.ts': { isVaultSecretText: () => false },
  }, { crypto: { randomUUID: () => 'request' } })
  store.attachClient({ close: noop, onStatus: noop, on: (f: any) => { event = f }, connect: noop })
  const before = store.getState().versions.conversation ?? 0
  event({ type: 'conversation.updated', conversation: { id: 'cnv_a', title: 'Vuelo a Madrid en marzo' } })
  assert.equal(store.getState().versions.conversation, before + 1)
  // Both read it from there: the sheet reloads its list and the chat its title when that version moves.
  const sessions = readFileSync(new URL('../src/chat/Sessions.tsx', import.meta.url), 'utf8')
  assert.match(sessions, /useStore\(\(s\) => s\.versions\.conversation \?\? 0\)/)
  assert.match(sessions, /useEffect\(\(\) => load\(\), \[load, version\]\)/)
  const faro = readFileSync(new URL('../src/views/Faro.tsx', import.meta.url), 'utf8')
  assert.match(faro, /\.get<Conversation>\(`\/api\/conversations\/\$\{id\}`\)[\s\S]{0,200}title: c\.title/)
  store.detachClient()
})
