import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * Asked for (14 nov 2026): in the Bitácora the sections (Te aviso, He hecho, Hoy, Algo no funciona…) were hard to tell
 * apart: their titles were small, faint capitals. Now each title is in Faro's serif, bold, in ink, with a brush stroke
 * of watercolour under it (the same titles head Finanzas' sections).
 */

const css = readFileSync(new URL('../src/styles/bitacora.css', import.meta.url), 'utf8')
const rule = (selector: string) => css.match(new RegExp(`\\n${selector.replace(/[.:]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? ''

test('a section title stands out: serif, bold, in ink, with a brush stroke under it', () => {
  const label = rule('.bt-label')
  assert.match(label, /font: 600 [\d.]+rem\/[\d.]+ var\(--serif\);/)
  assert.match(label, /color: var\(--ink\);/)
  assert.doesNotMatch(label, /text-transform: uppercase|--ink-faint/)
  const stroke = rule('.bt-label::after')
  // Its colour is the wash of its part of the page: the light by default (what asks for her hand), the sea for her
  // day, the sand for what Faro told her and the lighthouse's rose for what it did. Always a wash token.
  assert.match(stroke, /background: var\(--bt-wash, var\(--wash-light\)\);/)
  assert.match(stroke, /-webkit-mask: url\("data:image\/svg\+xml,/)
  assert.match(stroke, /\n  mask: url\("data:image\/svg\+xml,/)
  const css = readFileSync(new URL('../src/styles/bitacora.css', import.meta.url), 'utf8')
  assert.match(css, /#bt-day,\n#bt-morrow \{\n  --bt-wash: var\(--wash-sea\);/)
  assert.match(css, /#bt-told \{\n  --bt-wash: var\(--wash-sand\);/)
  assert.match(css, /#bt-done \{\n  --bt-wash: var\(--wash-rose\);/)
  assert.doesNotMatch(css, /#bt-(ask|health) \{[^}]*--bt-wash:/, 'what needs her hand keeps the light')
})
