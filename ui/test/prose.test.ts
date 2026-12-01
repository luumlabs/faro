import { test } from 'node:test'
import assert from 'node:assert/strict'
import { marked } from 'marked'
import { PART_MIN, splitProse } from '../src/components/chat/prose.ts'

/*
 * An answer drawn in parts (src/components/chat/prose.ts): while Faro writes, only the last part is rendered again.
 * The cut must change nothing she reads, must not move as the text grows, and must be the same for the reply in
 * flight and for the stored message.
 */

const para = (n: number, word = 'palabra') => Array.from({ length: n }, () => word).join(' ')
const html = (s: string) => marked.parse(s, { async: false, gfm: true, breaks: true }) as string

test('a short answer is one part; the parts always add up to the text', () => {
  assert.deepEqual(splitProse('Hola.'), ['Hola.'])
  const text = [para(120), para(120), '- uno\n- dos', para(150), '```\ncode\n\nmore\n```', para(200)].join('\n\n')
  const parts = splitProse(text)
  assert.ok(parts.length > 1)
  assert.equal(parts.join(''), text)
  for (const p of parts.slice(0, -1)) assert.ok(p.length >= PART_MIN, 'a part closes only after the minimum')
})

test('rendering the parts one by one gives the same HTML as rendering the whole', () => {
  const text = [
    `# Título\n\n${para(130)}`,
    para(140),
    '1. uno\n2. dos\n\n3. tres, tras una línea en blanco',
    para(120),
    '| a | b |\n|---|--:|\n| 1 | 2 |',
    para(130),
    '> una cita\n\n> y otra',
    para(130),
    '```ts\nconst a = 1\n\nconst b = 2\n```',
    para(130),
    '- [ ] pendiente\n- [x] hecho\n\n  párrafo dentro del elemento',
    para(160),
  ].join('\n\n')
  const parts = splitProse(text)
  assert.ok(parts.length >= 4)
  const squash = (s: string) => s.replace(/\s+/g, ' ').replace(/> </g, '><').trim()
  assert.equal(squash(parts.map(html).join('')), squash(html(text)))
})

test('never cuts inside a code fence, before a list item, a quote, a table row or an indented line', () => {
  const long = para(140)
  for (const next of ['- sigue la lista', '2. sigue la lista', '> cita', '| a | b |', '    código indentado', '  continuación', '[ref]: https://example.com']) {
    assert.deepEqual(splitProse(`${long}\n\n${next}\n`).length, 1, next)
  }
  const fenced = `${long}\n\n\`\`\`\n${para(200)}\n\nuna línea en blanco dentro\n\notra\n\`\`\`\n\n${para(140)}`
  const parts = splitProse(fenced)
  for (const p of parts) assert.equal((p.match(/^```/gm) ?? []).length % 2, 0, 'a fence opens and closes in the same part')
})

test('text with reference links is never cut (a definition may sit in another part)', () => {
  const text = `${para(140)} [el enlace][1]\n\n${para(140)}\n\n[1]: https://example.com`
  assert.deepEqual(splitProse(text), [text])
})

test('stable while it is written: the parts before the last never change as words arrive', () => {
  const text = [para(110), '1. uno\n2. dos', para(125), '## Otro título', para(135), '- a\n- b', para(145), 'Fin.'].join('\n\n')
  let before: string[] = []
  for (let n = 1; n <= text.length; n += 3) {
    const now = splitProse(text.slice(0, n))
    // Everything that was closed stays exactly as it was; only the last part may grow or be cut again.
    assert.deepEqual(now.slice(0, Math.max(0, before.length - 1)), before.slice(0, -1), `at ${n}`)
    before = now
  }
  // And what was shown while writing is what the stored message shows.
  assert.deepEqual(before.slice(0, -1), splitProse(text).slice(0, before.length - 1))
})

test('a line still arriving is not judged: «1» may yet become «1. …»', () => {
  const long = para(140)
  assert.equal(splitProse(`${long}\n\n1`).length, 1)
  assert.equal(splitProse(`${long}\n\n1. item`).length, 1)
  assert.equal(splitProse(`${long}\n\nUn párrafo nuevo`).length, 2)
})

test('a longer fence is not closed by a shorter one inside it: a ````markdown block with a ```js block is never cut', () => {
  const inner = `\`\`\`js\nconsole.log(1)\n\n${para(120)}\n\`\`\``
  const text = `Mira:\n\n\`\`\`\`markdown\n${para(120)}\n\n${inner}\n\n${para(60)}\n\`\`\`\`\n\n${para(140)}`
  const parts = splitProse(text)
  assert.equal(parts.join(''), text)
  // Cut only after the outer block is closed.
  assert.ok(parts.length >= 2)
  assert.ok(parts[0]!.trimEnd().endsWith('````'), 'the first part ends with the outer fence')
  const squash = (s: string) => s.replace(/\s+/g, ' ').replace(/> </g, '><').trim()
  assert.equal(squash(parts.map(html).join('')), squash(html(text)))
})

test('closeMarkdown keeps a four-backtick block with a three-backtick one inside open until the outer fence', async () => {
  const { closeMarkdown } = await import('../src/components/chat/steps.ts')
  const whole = '````markdown\n```js\nx\n```\n````\n\nfin'
  assert.equal(closeMarkdown(whole), whole, 'a balanced answer is left alone')
  assert.equal(closeMarkdown('````markdown\n```js\nx\n```'), '````markdown\n```js\nx\n```\n````', 'closed with the outer fence')
  const code = '````md\n```js\n**x and _y\n```\n````\n\nfin'
  assert.equal(closeMarkdown(code), code, 'markers inside the outer block are code, not emphasis')
})
