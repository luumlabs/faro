import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { peekOf, sourcesOf } from '../src/components/chat/thread.ts'
import { brandOfAddress } from '../src/finanzas/marks.ts'
import { t } from '../src/i18n/index.ts'
import type { Message } from '../src/api/store.ts'

type El = { type: unknown; props: Record<string, any> }
/** chat/Thread.tsx as it is, with React's drawing replaced (an element is { type, props }; hooks compute in place). */
function threadModule(): Record<string, any> {
  const react = {
    memo: (f: unknown) => f,
    useMemo: (f: () => unknown) => f(),
    useState: (v: unknown) => [v, () => {}],
    useRef: (current: unknown) => ({ current }),
    useContext: () => undefined,
    useEffect: () => {},
    useId: () => 'id',
  }
  const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
  const deps: Record<string, unknown> = {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-dom': { createPortal: (children: unknown) => ({ type: 'portal', props: { children } }) },
    '../i18n/index.ts': { t },
    '../finanzas/marks.ts': { brandOfAddress },
    '../art/Marks.tsx': { Mark: 'Mark' },
    './Reader.tsx': { useReader: () => undefined },
  }
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL('../src/chat/Thread.tsx', import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => deps[name] ?? {} })
  return module.exports
}
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) all(n, out)
  else if (node && typeof node === 'object' && 'type' in node) {
    out.push(node as El)
    all((node as El).props?.children, out)
  }
  return out
}
const textOf = (node: unknown): string => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join(' ') : node && typeof node === 'object' && 'props' in node ? textOf((node as El).props.children) : '')

/*
 * The sources under an answer, that she can touch (docs/visual/diseno-articulos.md §1.8; critica.md §6.3, §11.4 A4):
 * each one names the step that read or found it (what the Mac opens it by: api/reader.ts), the row shows each site
 * with its drawn mark and never a number in a circle (the number is in its name), and what the Mac says of a source
 * for its slip is read with care.
 */

let seq = 0
const said = (calls: { name: string }[]): Message => ({ id: `m${++seq}`, seq, conversationId: 'c', role: 'assistant', content: '', reasoning: '', source: 'agent', hidden: false, createdAt: '', toolCalls: calls.map((c, i) => ({ id: `c${seq}_${i}`, name: c.name, arguments: '{}' })) })
const result = (m: Message, i: number, content: string): Message => ({ id: `r${++seq}`, seq, conversationId: 'c', role: 'tool', content, reasoning: '', source: 'tool', hidden: false, createdAt: '', toolCallId: m.toolCalls![i]!.id, toolName: m.toolCalls![i]!.name })

test('each source names the step that read or found it, and its title as that step said it', () => {
  const a = said([{ name: 'web_fetch' }, { name: 'browser_open' }])
  const fetched = result(a, 0, '# El faro vuelve   a encenderse\nhttps://www.diario.example/cultura/faro?utm_source=x\n\nTexto')
  const browsed = result(a, 1, 'Ahora en: (sin título) — https://bbc.example/news/faro\n\n## Texto')
  assert.deepEqual(sourcesOf([a, fetched, browsed]), [
    { url: 'https://www.diario.example/cultura/faro', site: 'diario.example', from: fetched.id, title: 'El faro vuelve a encenderse' },
    { url: 'https://bbc.example/news/faro', site: 'bbc.example', from: browsed.id },
  ])
  // A search that found them: each names the search's message.
  const b = said([{ name: 'web_search' }])
  const found = result(b, 0, 'Resultados:\n- Faros del mundo — https://revista.example/faros\n- La torre — https://enciclopedia.example/torre')
  assert.deepEqual(sourcesOf([b, found]).map((s) => [s.site, s.from, s.title]), [['revista.example', found.id, 'Faros del mundo'], ['enciclopedia.example', found.id, 'La torre']])
})

test('what the Mac says of a source for its slip: only its shape; anything else is left out', () => {
  const good = { v: 1, url: 'https://diario.example/cultura/faro', site: 'diario.example', title: '  El faro  ', description: 'La linterna vuelve.', published: '2026-11-14T07:30:00.000Z', minutes: 4, readable: true }
  assert.deepEqual(peekOf(good), { url: good.url, site: 'diario.example', title: 'El faro', description: 'La linterna vuelve.', published: good.published, minutes: 4, readable: true })
  assert.deepEqual(peekOf({ ...good, readable: false }), { url: good.url, site: 'diario.example', title: 'El faro', description: 'La linterna vuelve.', published: good.published, readable: false }, 'minutes only for what reads here')
  for (const bad of [null, [], 'x', { ...good, url: 'javascript:alert(1)' }, { ...good, site: '' }, { ...good, readable: 'yes' }]) assert.equal(peekOf(bad), undefined, JSON.stringify(bad))
  const odd = peekOf({ ...good, published: 'mañana', minutes: 500, title: 7, description: 'x'.repeat(900) })!
  assert.deepEqual([odd.published, odd.minutes, odd.title, odd.description!.length], [undefined, undefined, undefined, 400])
})

test('the row: each site with its drawn mark when the house has one, never a number in a circle; the number is in its name', () => {
  const { Sources } = threadModule()
  const row = Sources({ sources: [{ url: 'https://github.com/faro/faro', site: 'github.com', from: 'r1' }, { url: 'https://diario.example/cultura/faro', site: 'diario.example', from: 'r2', title: 'El faro' }] }) as El
  const els = all(row)
  const buttons = els.filter((e) => e.type === 'button')
  assert.deepEqual(JSON.parse(JSON.stringify(buttons.map((b) => [b.props.className, b.props['aria-label']]))), [['src', 'Fuente 1: github.com'], ['src', 'Fuente 2: diario.example']])
  // What is seen is the sites (and a mark for the one the house draws): no digit, no circle, no link out of Faro.
  assert.equal(textOf(row).replace(/\s+/g, ' ').trim(), 'Fuentes: github.com diario.example')
  assert.deepEqual(JSON.parse(JSON.stringify(els.filter((e) => e.type === 'Mark').map((e) => e.props.mark))), [{ kind: 'brand', id: brandOfAddress('https://github.com/faro/faro') }])
  assert.ok(brandOfAddress('https://github.com/faro/faro'), 'the house draws GitHub')
  assert.ok(!els.some((e) => e.type === 'a' || e.type === 'circle' || e.type === 'ol'))
  // The slip and the sheet come only when asked for; and nothing in this file draws HTML from outside.
  assert.ok(!els.some((e) => e.type === 'portal'))
  const code = readFileSync(new URL('../src/chat/Thread.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(code, /dangerouslySetInnerHTML|url\(/)
})
