import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// A connector Faro installs on her Mac (npx, uvx) is one named version, never «whatever is newest today»: a
// package replaced tomorrow does not reach her by itself. Moving to a newer one is a change in the catalog.

type Entry = { slug?: string; id?: string; command?: string; args?: string[] }
const catalog = JSON.parse(readFileSync(join(import.meta.dirname, '../src/services/connectors.json'), 'utf8')) as Entry[]
const name = (c: Entry) => c.slug ?? c.id ?? '?'

/** The package an entry runs: after npx's `-y`, uvx's `--from`, or the first argument that is not a flag (or a flag's value). */
function packageOf(c: Entry): string {
  const args = c.args ?? []
  const from = args.indexOf('--from')
  if (from >= 0) return args[from + 1] ?? ''
  return args.find((a, i) => !a.startsWith('-') && !(args[i - 1]?.startsWith('--') && args[i - 1] !== '-y')) ?? ''
}

test('every connector the catalog installs with npx or uvx names its version', () => {
  const local = catalog.filter((c) => c.command === 'npx' || c.command === 'uvx')
  assert.ok(local.length >= 10)
  for (const c of local) {
    const pkg = packageOf(c)
    if (pkg.startsWith('git+')) assert.match(pkg, /@[0-9a-f]{40}$/, `${name(c)}: a repository is pinned to one commit`)
    else assert.match(pkg, /^(@[\w.-]+\/)?[\w.-]+@\d+(\.\d+)+$/, `${name(c)}: ${pkg || '(sin paquete)'} has no fixed version`)
    assert.ok(!(c.args ?? []).some((a) => /@latest$/.test(a)), name(c))
  }
})
