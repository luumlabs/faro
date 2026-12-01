// Every row of a permission card is named in her language (FARO_LANG=en before anything loads, as in the app): the
// server sends each row with a Spanish key («Tope por compra», «Caduca»…) and the card says its name in English or in
// Spanish. Read from the server's sources as text (no server code runs), so a row a tool adds tomorrow without a name
// fails here instead of showing up in Spanish on an English card.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'

process.env.FARO_LANG = 'en'

const { fieldKey, fieldLabel, humanValue } = await import('../src/components/approval-words.ts')
const { default: es } = await import('../src/i18n/es/approvalCard.ts')
const { default: en } = await import('../src/i18n/en/approvalCard.ts')

const SERVER = new URL('../../server/src/', import.meta.url)

/** Rows whose name is a name: the same in every language. */
const NAMES = new Set(['Faro'])

const sources = (dir: URL): URL[] =>
  readdirSync(dir).flatMap((f) => {
    const p = new URL(f, dir)
    if (statSync(p).isDirectory()) return f === 'i18n' ? [] : sources(new URL(`${f}/`, dir))
    return f.endsWith('.ts') ? [p] : []
  })

/**
 * From `at` (just after `details:`, `details =` or an opening bracket), the expression up to its end at depth 0; with
 * `whole`, the block up to its closing bracket (a function's body).
 */
function expression(src: string, at: number, whole = false): string {
  let depth = 0
  let quote = ''
  for (let i = at; i < src.length; i++) {
    const c = src[i]!
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return src.slice(at, i)
      depth--
    } else if (depth === 0 && !whole && (c === ',' || c === ';')) return src.slice(at, i)
  }
  return src.slice(at)
}

/**
 * A row name written bare (`Sesión`, `Cuándo`): a capital and then letters of any alphabet. `\w` stops at an accent, and
 * a guard that stops at an accent never sees the row it should be checking.
 */
const BARE = String.raw`\p{Lu}[\p{L}\d_]*`

/** The row names in an expression: object keys (bare or quoted) that start with a capital, as every row name does. */
const keysIn = (text: string) => [...text.matchAll(new RegExp(String.raw`[{,]\s*(?:'([^']+)'|"([^"]+)"|(${BARE}))\s*:(?!:)`, 'gu'))].map((m) => (m[1] ?? m[2] ?? m[3])!).filter((k) => /^[\p{Lu}¿]/u.test(k))

/**
 * Every row name the server writes, with where: the keys of what is written as an approval's `details` (an object, a
 * ternary or a spread of them), the rows added one by one (`details.X =`, `details['X'] =`, `details[a ? 'X' : 'Y'] =`),
 * those of a page step (`declaredAction(…)`) and those of a helper that builds them (`function mailDetails`). Keys
 * computed with say() are in her language already and are not read.
 */
function serverRows(): Map<string, string[]> {
  const rows = new Map<string, string[]>()
  const add = (k: string, where: string) => rows.set(k, [...(rows.get(k) ?? []), where])
  for (const file of sources(SERVER)) {
    const src = readFileSync(file, 'utf8')
    const name = file.pathname.slice(SERVER.pathname.length)
    const line = (i: number) => `${name}:${src.slice(0, i).split('\n').length}`
    for (const m of src.matchAll(/\bdetails\s*(?::\s*Record<string,\s*string>\s*=|:|=(?!=))/g)) for (const k of keysIn(expression(src, m.index! + m[0].length))) add(k, line(m.index!))
    for (const m of src.matchAll(new RegExp(String.raw`\bdetails(?:\.(${BARE})|\[([^\]]+)\])\s*=(?!=)`, 'gu'))) for (const k of m[1] ? [m[1]] : [...m[2]!.matchAll(/'([^']+)'/g)].map((q) => q[1]!)) add(k, line(m.index!))
    for (const m of src.matchAll(/\bdeclaredAction\(/g)) for (const k of keysIn(expression(src, m.index! + m[0].length, true))) add(k, line(m.index!))
    for (const m of src.matchAll(/function \w+Details\([^)]*\)[^{]*\{/g)) {
      const body = expression(src, m.index! + m[0].length, true)
      for (const k of [...keysIn(body), ...[...body.matchAll(new RegExp(String.raw`\b\w+(?:\.(${BARE})|\['([^']+)'\])\s*=(?!=)`, 'gu'))].map((q) => (q[1] ?? q[2])!)]) add(k, line(m.index!))
    }
  }
  return rows
}

test('every row the server can put on a card has a name in Spanish and in English', { skip: !existsSync(SERVER) }, () => {
  const rows = serverRows()
  // The walk found the rows (an empty walk would pass for nothing).
  // «Sesión» and «Alcance» are written as `details.Sesión = …`: a walk that stops at an accent never saw the first.
  for (const k of ['Para', 'Asunto', 'Mensaje', 'Comando', 'Sitio', 'Total', 'Compra', 'Tope por compra', 'Tu orden', 'Por qué te pregunto', 'Punto', 'Tecla', 'Paso', 'Fuente', 'Sesión', 'Alcance', 'Proceso', 'Sustituye']) assert.ok(rows.has(k), `the walk finds «${k}»`)
  const unnamed = [...rows].filter(([k]) => !NAMES.has(k) && !fieldKey(k)).map(([k, where]) => `«${k}» (${where.join(', ')})`)
  assert.deepEqual(unnamed, [], 'rows the server writes with no name in her language')
  for (const k of rows.keys()) {
    const key = fieldKey(k)
    if (!key) continue
    const short = key.slice('approvalCard.'.length) as keyof typeof en
    assert.equal(typeof es[short], 'string', `es ${key}`)
    assert.equal(typeof en[short], 'string', `en ${key}`)
  }
})

test('a purchase authorized ahead reads in English: what, maximum per purchase, currency, site, payments, expires, for', () => {
  // What the server sends for purchase_authorize (server/src/tools/purchase.ts), in the order it sends them.
  const card = ['Compra', 'Tope por compra', 'Moneda', 'Sitio', 'Pagos', 'Caduca', 'Vale para'].map((k) => fieldLabel(k, 'purchase_authorize'))
  assert.deepEqual(card, ['What', 'Maximum per purchase', 'Currency', 'Site', 'Payments', 'Expires', 'For'])
  // And in Spanish, the very words the server uses.
  for (const [k, word] of [['campoCompra', 'Compra'], ['campoTopePorCompra', 'Tope por compra'], ['campoMoneda', 'Moneda'], ['campoPagos', 'Pagos'], ['campoCaduca', 'Caduca'], ['campoValePara', 'Vale para']] as const) assert.equal(es[k], word)
})

test('a standing trust for a store reads in English: budget, replaces, your instruction', () => {
  // What the server sends for payment_trust (server/src/services/payment-trust.ts).
  const card = ['Sitio', 'Tope por compra', 'Presupuesto', 'Pagos', 'Moneda', 'Vale para', 'Sustituye', 'Tu orden'].map((k) => fieldLabel(k, 'payment_trust'))
  assert.deepEqual(card, ['Site', 'Maximum per purchase', 'Budget', 'Payments', 'Currency', 'For', 'Replaces', 'Your instruction'])
  assert.deepEqual([es.campoPresupuesto, es.campoSustituye, es.campoTuOrden], ['Presupuesto', 'Sustituye', 'Tu orden'])
})

test('«Para» is who a message goes to, and what a new agent or a way to another agent is for', () => {
  assert.equal(fieldLabel('Para', 'mail_send'), 'To')
  assert.equal(fieldLabel('Para'), 'To')
  assert.equal(fieldLabel('Para', 'agent_create'), 'For')
  assert.equal(fieldLabel('Para', 'agent_grant_request'), 'For')
  assert.equal(es.campoParaQueEs, 'Para')
})

test('a payment with the site’s own saved method says so in her language, on the card and in its receipt line', () => {
  // The server's value is contract (browser.ts checks it again before paying): the card only says it in her words.
  const browser = readFileSync(new URL('tools/browser.ts', SERVER), 'utf8')
  assert.match(browser, /Tarjeta: card\?\.label \?\? 'Método guardado en el sitio'/)
  assert.equal(humanValue('Tarjeta', 'Método guardado en el sitio'), 'The payment method saved on the site')
  assert.equal(es.metodoGuardadoEnElSitio, 'Método guardado en el sitio')
  assert.equal(humanValue('Tarjeta', 'Visa ·· 4242'), 'Visa ·· 4242')
  const card = readFileSync(new URL('../src/ui/PermissionCard.tsx', import.meta.url), 'utf8')
  assert.match(card, /humanValue\('Tarjeta', String\(a\.details\.Tarjeta \?\? ''\)\)/)
  // Each row is named for its request.
  assert.match(card, /<dt>\{fieldLabel\(name, tool\)\}<\/dt>/)
})
