/*
 * Words from outside as HTML (audit of 10 Nov 2026, M5; carried from ui/test/markdown-policy.test.ts with the new
 * interface's file names). The invariants, for any interface that renders an answer:
 *
 *  1. One door: outside text becomes HTML in exactly one module, through one sanitizer.
 *  2. An allow-list of Markdown's own tags: no form control, image, frame, SVG, style or script can come out.
 *  3. No `class`, `id`, `style`, `data-*`, `aria-*` or handler survives — an answer cannot wear the app's CSS (a fake
 *     permission card or button). The only class kept is `language-…` on <code>, which `marked` writes itself.
 *  4. Links are absolute http(s) or mailto; nothing relative, nothing with another scheme.
 *  5. Without a DOM to sanitize in, nothing passes as HTML.
 *
 * Node has no DOM, so the sanitizer's verdicts are checked through the policy it runs on every attribute
 * (`keepsAttr`) and the tag lists it is given; rule 5 is checked for real.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { marked } from 'marked'
import { INLINE_TAGS, PROSE_TAGS, inlineMarkdownHtml, keepsAttr, markdownHtml, safeHref } from '../src/components/markdown.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

const src = fileURLToPath(new URL('../src', import.meta.url))
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : /\.tsx?$/.test(f) ? [join(dir, f)] : []))
const rel = (f: string) => f.slice(src.length + 1)

test('one door: only components/markdown.ts sanitizes, and every innerHTML sink is fed by it', () => {
  const sinks: string[] = []
  for (const f of files(src)) {
    const text = readFileSync(f, 'utf8')
    if (rel(f) !== 'components/markdown.ts') {
      assert.ok(!/from 'dompurify'|DOMPurify\./.test(text), `${rel(f)} must not sanitize on its own`)
      assert.ok(!/marked\.(parse|parseInline)\(/.test(text), `${rel(f)} must not render Markdown on its own`)
    }
    if (/dangerouslySetInnerHTML|\.innerHTML\s*=/.test(text)) sinks.push(rel(f))
  }
  // The one sink of the new interface: what Faro says, through markdown.ts. A new one must be argued here (and, if
  // it draws the app's own markup rather than outside words, say so next to its name).
  assert.deepEqual(sinks.sort(), ['chat/Prose.tsx'])
  for (const f of sinks) assert.match(readFileSync(join(src, f), 'utf8'), /(markdownHtml|inlineMarkdownHtml)\(/, f)
  // And that sink takes its HTML from nowhere else: every `__html` in it is the sanitizer's own output.
  const prose = readFileSync(join(src, 'chat/Prose.tsx'), 'utf8')
  assert.deepEqual([...prose.matchAll(/__html:\s*([^}\s]+)/g)].map((m) => m[1]), ['html'])
  assert.match(prose, /const html = useMemo\(\(\) => markdownHtml\(text\), \[text\]\)/)
})

test('the tag allow-list is Markdown\'s own: nothing that takes input, loads, frames, scripts or styles', () => {
  const never = ['script', 'style', 'link', 'meta', 'base', 'iframe', 'frame', 'object', 'embed', 'img', 'picture', 'video', 'audio', 'source', 'svg', 'math', 'form', 'input', 'button', 'select', 'option', 'textarea', 'label', 'details', 'summary', 'dialog', 'template', 'slot', 'div', 'span', 'section', 'canvas']
  for (const t of never) {
    assert.ok(!(PROSE_TAGS as readonly string[]).includes(t), `<${t}> in answers`)
    assert.ok(!(INLINE_TAGS as readonly string[]).includes(t), `<${t}> inline`)
  }
  // Everything `marked` writes for GFM is in it, so real answers lose nothing.
  const sample = '# h\n\n## h2\n\n> q\n\n- a\n- [ ] todo\n- [x] done\n\n3. three\n\n```ts\ncode\n```\n\n`c` **b** *i* ~~d~~ [l](https://example.com "t")\n\n| a | b |\n|:-:|--:|\n| 1 | 2 |\n\n---\nline\nbreak'
  const tags = new Set([...marked.parse(sample, { async: false }).matchAll(/<([a-z0-9]+)/g)].map((m) => m[1]!))
  for (const t of tags) assert.ok((PROSE_TAGS as readonly string[]).includes(t), `marked writes <${t}>`)
  assert.ok(tags.has('table') && tags.has('pre') && tags.has('del') && !tags.has('input'), 'a task box is a character, not a form control')
  assert.ok(INLINE_TAGS.every((t) => (PROSE_TAGS as readonly string[]).includes(t)))
})

test('no class, id, style, data-*, aria-* or handler survives on any tag', () => {
  for (const tag of [...PROSE_TAGS, 'div', 'span', 'button']) {
    for (const [name, value] of [
      ['class', 'ap-card ap-chat'], ['class', 'btn primary ap-yes'], ['class', 'language-ts btn'], ['id', 'root'], ['style', 'position:fixed'],
      ['data-ask', 'x'], ['data-n', '1'], ['aria-label', 'x'], ['role', 'button'], ['onclick', 'x()'], ['name', 'x'], ['target', '_self'], ['src', 'https://x.example/a.png'],
      ['tabindex', '0'], ['contenteditable', 'true'], ['hidden', ''],
    ] as const)
      assert.equal(keepsAttr(tag, name, value), false, `<${tag} ${name}="${value}">`)
  }
})

test('kept, because marked writes them: the code language, a table\'s alignment, a list\'s start, a link\'s title', () => {
  assert.equal(keepsAttr('code', 'class', 'language-ts'), true)
  assert.equal(keepsAttr('CODE', 'class', 'language-c++'), true)
  assert.equal(keepsAttr('pre', 'class', 'language-ts'), false, 'only on <code>')
  assert.equal(keepsAttr('code', 'class', 'language-ts ap-card'), false, 'only that one class')
  assert.equal(keepsAttr('td', 'align', 'right'), true)
  assert.equal(keepsAttr('th', 'align', 'center'), true)
  assert.equal(keepsAttr('p', 'align', 'center'), false)
  assert.equal(keepsAttr('td', 'align', 'justify;x'), false)
  assert.equal(keepsAttr('ol', 'start', '3'), true)
  assert.equal(keepsAttr('ol', 'start', 'x'), false)
  // A link's tooltip is the app's (the real destination), never the answer's.
  assert.equal(keepsAttr('a', 'title', 'anything'), false)
  assert.equal(keepsAttr('p', 'title', 'anything'), false)
})

test('links: absolute http(s) or mailto, only on <a>', () => {
  for (const ok of ['https://example.com/a?b=1#c', 'HTTP://example.com', 'mailto:ana@example.com']) {
    assert.ok(safeHref(ok), ok)
    assert.equal(keepsAttr('a', 'href', ok), true)
  }
  for (const bad of ['javascript:alert(1)', ' javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'faro://pair?d=x', 'tel:+34600000000', 'sms:1', '//evil.example', '/index.html', '../x', '#root', 'index.html', 'capacitor://localhost/', '']) {
    assert.ok(!safeHref(bad), bad)
    assert.equal(keepsAttr('a', 'href', bad), false, bad)
  }
  assert.equal(keepsAttr('code', 'href', 'https://example.com'), false)
})

test('text marked cannot parse (thousands of nesting markers on one line) is shown as its words, never thrown', () => {
  // marked recurses on these and overflows the stack while a message is drawn (V8 at about 2,550 «>»).
  for (const text of ['>'.repeat(20_000), '1. '.repeat(10_000) + 'x', '- '.repeat(20_000) + 'x']) {
    const out = markdownHtml(text)
    assert.ok(out.length >= text.length, 'all of it is there')
    assert.ok(!/<[a-z]/i.test(out), 'as text')
    assert.equal(typeof inlineMarkdownHtml(text), 'string')
  }
})

test('with no DOM to sanitize in, raw HTML comes out as text, never as HTML', () => {
  const evil = 'Hola <div class="ap-card"><a class="btn primary" href="https://evil.example">Sí</a></div><img src=x onerror=alert(1)>'
  for (const out of [markdownHtml(evil), inlineMarkdownHtml(evil)]) {
    assert.ok(!/<[a-z]/i.test(out), out)
    assert.match(out, /&#60;div class=&#34;ap-card&#34;&#62;/)
  }
})

/**
 * What these catch freezes the window for minutes (a parser gone quadratic or worse): about 70 ms each when it is
 * fine, so a few seconds leaves room for a busy machine (another build running) without hiding the real failure.
 */
const SLOW_MS = 3000

test('a degenerate run of emphasis marks renders in a fraction of a second (A079)', async () => {
  const { markdownHtml, inlineMarkdownHtml } = await import('../src/components/markdown.ts')
  for (const text of ['Claro. ' + '_'.repeat(40_000), '__'.repeat(20_000) + 'a', 'x ' + 'a_'.repeat(20_000), '*'.repeat(40_000)]) {
    for (const render of [markdownHtml, inlineMarkdownHtml]) {
      const t0 = cpuNow()
      render(text)
      assert.ok(cpuNow() - t0 < SLOW_MS, `${text.slice(0, 12)}… took ${Math.round(cpuNow() - t0)} ms`)
    }
  }
  // Ordinary text passes untouched; past the limit every mark is escaped except inside a fenced block.
  const { calm } = await import('../src/components/markdown.ts')
  assert.equal(calm('**hola** y _tú_'), '**hola** y _tú_')
  const long = '```\n' + 'snake_case ' + '\n```\n' + '_'.repeat(2100)
  assert.equal(calm(long), '```\nsnake_case \n```\n' + '\\_'.repeat(2100))
})

test('a long run of spaces, newlines or brackets does not freeze the window either (A212)', async () => {
  const { markdownHtml, inlineMarkdownHtml, calm } = await import('../src/components/markdown.ts')
  const { closeMarkdown } = await import('../src/components/chat/steps.ts')
  const { noteLine } = await import('../src/components/chat/turn.ts')
  const spaces = ' '.repeat(40_000)
  const cases = ['Aquí tienes la tabla:\n\n| a |' + spaces + '| b |', 'x' + spaces + 'y', spaces + 'fin', 'Hola' + '\n'.repeat(40_000) + 'fin', '[' .repeat(40_000)]
  for (const text of cases) {
    const t0 = cpuNow()
    closeMarkdown(text)
    markdownHtml(text)
    inlineMarkdownHtml(text)
    noteLine(text)
    assert.ok(cpuNow() - t0 < SLOW_MS, `${text.slice(0, 12)}… took ${Math.round(cpuNow() - t0)} ms`)
  }
  // A run longer than the limit reads the same, shorter; ordinary spacing is untouched.
  assert.equal(calm('a' + ' '.repeat(5000) + 'b'), 'a' + ' '.repeat(200) + 'b')
  assert.equal(calm('a' + '\n'.repeat(5000) + 'b'), 'a\n\nb')
  assert.equal(calm('a\t'.repeat(10) + '    código'), 'a\t'.repeat(10) + '    código')
  assert.equal(noteLine('**Voy a revisar** tus [tareas](https://x.example). Luego te cuento.'), 'Voy a revisar tus tareas.')
})
