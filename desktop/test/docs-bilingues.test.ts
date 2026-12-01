import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
 * Every public document is in English and in Spanish, each with the link to its twin at the top, and the newest entry of the
 * CHANGELOG says its changes in both languages, with the same numbers (a time, a size or a count). Whether a sentence is true
 * of the code is not something a test of the text can say: the behaviours the documents describe have their own tests.
 * deploy/DISEÑO.md was in Spanish only (no English twin, a process banner,
 * her chat approval quoted): it is one of the files publicar/exclude.txt keeps out of the public copy, which is checked here
 * too, with the rule build-public.sh applies (what exclude.txt names has to exist).
 */

const ROOT = join(import.meta.dirname, '..', '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

/**
 * The files of docs/ that are Faro's: what git tracks or would track. A note of the maintainer's own that git ignores
 * (a plan, an audit kept beside the code) is not a public document and has no twin to have.
 */
function docs(): string[] {
  try {
    const listed = execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'docs'], { encoding: 'utf8' })
    return [...new Set(listed.split('\0').filter(Boolean).filter((p) => /^docs\/[^/]+$/.test(p) && existsSync(join(ROOT, p))).map((p) => p.slice('docs/'.length)))]
  } catch {
    // No git here (a copy without its history): every file in the folder is one.
    return readdirSync(join(ROOT, 'docs'))
  }
}

test('each document in docs/ has its Spanish twin, and the two link to each other', () => {
  const english = docs().filter((f) => f.endsWith('.md') && !f.endsWith('.es.md'))
  assert.ok(english.length >= 6, english.join(', '))
  for (const f of english) {
    const twin = f.replace(/\.md$/, '.es.md')
    assert.ok(existsSync(join(ROOT, 'docs', twin)), `docs/${f} has no ${twin}`)
    assert.match(read(`docs/${f}`).split('\n', 1)[0]!, new RegExp(`href="${twin.replace('.', '\\.')}"`), `docs/${f} links to ${twin}`)
    assert.match(read(`docs/${twin}`).split('\n', 1)[0]!, new RegExp(`href="${f.replace('.', '\\.')}"`), `docs/${twin} links to ${f}`)
  }
  for (const f of docs().filter((n) => n.endsWith('.es.md'))) assert.ok(existsSync(join(ROOT, 'docs', f.replace('.es.md', '.md'))), `docs/${f} has no English twin`)
  for (const name of ['README', 'ROADMAP']) assert.ok(existsSync(join(ROOT, `${name}.md`)) && existsSync(join(ROOT, `${name}.es.md`)), `${name} in both languages`)
})

test('the newest CHANGELOG entry carries its changes in English and in Spanish', () => {
  const text = read('CHANGELOG.md')
  const start = text.indexOf('\n## [')
  const entry = text.slice(start + 1, text.indexOf('\n## [', start + 1))
  const [english, spanish] = entry.split('### En español')
  assert.ok(spanish, 'the entry has its «En español» part')
  for (const [name, part] of [['English', english!], ['Spanish', spanish]] as const) assert.ok((part.match(/^- \*\*/gm) ?? []).length >= 8, `${name}: its new things are listed`)
  // The privacy page is where what leaves the Mac is said, in each language: the entry points to its own.
  assert.match(english!, /\]\(docs\/privacy\.md\)/)
  assert.match(spanish, /\]\(docs\/privacy\.es\.md\)/)
})

/** The numbers a text gives (times, sizes, versions, counts): not those of its code, links, tags, addresses or amounts of money in an example. */
const numbers = (text: string) =>
  [...new Set(text.replace(/\]\([^)]*\)|`[^`]*`|<[^>]*>|https?:\/\/\S+|[€$£]\s?\d[\d.,]*|\d[\d.,]*\s?[€$£]/g, ' ').replace(/(\d),(\d)/g, '$1.$2').match(/\d+(?:\.\d+)?/g) ?? [])].sort()

test('a document gives the same numbers in English and in Spanish: a time, a size or a count changed in one language only is false in the other', () => {
  const english = docs().filter((f) => f.endsWith('.md') && !f.endsWith('.es.md'))
  for (const f of english) assert.deepEqual(numbers(read(`docs/${f}`)), numbers(read(`docs/${f.replace(/\.md$/, '.es.md')}`)), `docs/${f} and its twin give different numbers`)
  const text = read('CHANGELOG.md')
  const start = text.indexOf('\n## [')
  const [en, es] = text.slice(start + 1, text.indexOf('\n## [', start + 1)).split('### En español')
  assert.deepEqual(numbers(en!), numbers(es!), 'the newest CHANGELOG entry gives different numbers in its two languages')
})

test('publicar/exclude.txt keeps deploy/DISEÑO.md out of the public copy, and every line of it names something that exists', (t) => {
  const file = join(ROOT, 'publicar', 'exclude.txt')
  if (!existsSync(file)) return t.skip('the public copy does not carry publicar/')
  const names = readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean)
  assert.ok(names.includes('deploy/DISEÑO.md'.normalize('NFC')), 'the design document stays out of the public copy for now')
  for (const n of names) assert.ok(existsSync(join(ROOT, n.replace(/\/$/, ''))), `exclude.txt names ${n}, which is not there (build-public.sh would stop)`)
})
