import { test } from 'node:test'
import assert from 'node:assert/strict'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

/*
 * The two catalogs say the same things: every namespace and key is in both, with the same holes ({n}, {name}) in each
 * sentence, and a sentence that changes with the number (`one`, `other`) is such in both and has the same holes in
 * each form. A key in one language only shows up as Spanish in her English (or the other way round) until someone
 * notices.
 */

type Catalog = Record<string, Record<string, unknown>>
const holes = (s: unknown): string => (typeof s === 'string' ? [...s.matchAll(/\{(\w+)(?::\w+)?\}/g)].map((m) => m[1]).sort().join(',') : '')
const forms = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined)

test('es and en have the same namespaces and keys', () => {
  const problems: string[] = []
  const a = es as Catalog
  const b = en as Catalog
  for (const ns of new Set([...Object.keys(a), ...Object.keys(b)])) {
    for (const key of new Set([...Object.keys(a[ns] ?? {}), ...Object.keys(b[ns] ?? {})])) {
      if (!(key in (a[ns] ?? {}))) problems.push(`only in en: ${ns}.${key}`)
      else if (!(key in (b[ns] ?? {}))) problems.push(`only in es: ${ns}.${key}`)
    }
  }
  assert.deepEqual(problems, [])
})

test('the same holes in each sentence, and the same forms where it changes with the number', () => {
  const problems: string[] = []
  const a = es as Catalog
  const b = en as Catalog
  for (const ns of Object.keys(a)) {
    for (const key of Object.keys(a[ns]!)) {
      const x = a[ns]![key]
      const y = b[ns]?.[key]
      if (y === undefined) continue
      const [fx, fy] = [forms(x), forms(y)]
      if (!!fx !== !!fy) problems.push(`${ns}.${key}: changes with the number in ${fx ? 'es' : 'en'} only`)
      else if (fx && fy) {
        for (const form of ['one', 'other']) if (holes(fx[form]) !== holes(fy[form])) problems.push(`${ns}.${key}.${form}: {${holes(fx[form])}} in es, {${holes(fy[form])}} in en`)
      } else if (holes(x) !== holes(y)) problems.push(`${ns}.${key}: {${holes(x)}} in es, {${holes(y)}} in en`)
    }
  }
  assert.deepEqual(problems, [])
})
