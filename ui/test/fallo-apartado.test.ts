import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * Asked for: a way to dismiss a trouble that stays in the feed until it is fixed (a provider out of credit, say),
 * when the person does not want to fix it right now:
 *   - in the Bitácora a trouble has «Ahora no» beside what fixes it; touching it takes the line away at once (and
 *     «Algo no funciona» above with it), and tells the Mac;
 *   - at the top of Ajustes each failing notice can also be dismissed («Quitar») via the same `/api/health/aside`
 *     mechanism, hiding it from the top list (with a discreet toggle to inspect hidden notices if any exist).
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('the Bitácora shows only what she has not put aside, and «Ahora no» puts it aside at once', () => {
  const today = read('api/today.ts')
  assert.match(today, /setFailing\(\(list\) => list\.map\(\(p\) => \(p\.id === id \? \{ \.\.\.p, aside: true \} : p\)\)\)\n    void api\(\)\n      \.post\('\/api\/health\/aside', \{ id \}\)/)
  assert.match(today, /failing: failing\.filter\(\(p\) => !p\.aside\)/)
  const page = read('views/Bitacora.tsx')
  assert.match(page, /<Trouble key=\{p\.id\} part=\{p\} onAside=\{\(\) => putAside\(p\.id\)\} \/>/)
  // The header's «Algo no funciona» is said from the same list.
  assert.match(page, /const \{ today, failing, failed, online, retry, putAside, readAt \} = useToday\(\)/)
})

test('«Ahora no» / «Quitar» sits beside what fixes it in both Bitácora and Ajustes, with hidden notices tucked away cleanly', () => {
  const trouble = read('ui/Trouble.tsx')
  assert.match(trouble, /\{onAside && \(\n\s+<button type="button" className="link health-aside" onClick=\{onAside\}>\n\s+\{asideLabel \?\? t\('ui\.ahoraNo'\)\}/)
  assert.match(trouble, /\{\(does \|\| onAside\) && \(\n\s+<div className="health-acts">/)
  const ajustes = read('views/Ajustes.tsx')
  assert.match(ajustes, /<Trouble key=\{p\.id\} part=\{p\} onAside=\{\(\) => putAside\(p\.id\)\} asideLabel=\{t\('ajustes\.quitar'\)\} \/>/)
  assert.match(ajustes, /<Trouble key=\{p\.id\} part=\{p\} onAside=\{\(\) => restoreAside\(p\.id\)\} asideLabel=\{t\('ajustes\.mostrarDeNuevo'\)\} \/>/)
  assert.match(ajustes, /splitHealthNotices\(failing, asideOverrides\)/)
  assert.match(ajustes, /post<\{ ok\?: boolean \}>\('\/api\/health\/aside', aside \? \{ id \} : \{ id, aside: false \}\)/)
  assert.match(ajustes, /t\('ajustes\.avisosOcultos', \{ n: hiddenFailing\.length \}\)/)
  assert.match(read('i18n/es/ui.ts'), /\n  ahoraNo: 'Ahora no',/)
  assert.match(read('i18n/en/ui.ts'), /\n  ahoraNo: 'Not now',/)
  // The Mac's guide keeps its button where it was.
  const css = read('styles/cards.css')
  assert.match(css, /\.health-do \{\n  display: flex;\n  margin-top: 10px;\n  margin-bottom: 4px;\n\}\n\.health-acts \.health-do \{\n  margin: 0;\n\}/)
})
