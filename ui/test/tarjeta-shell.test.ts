// What the cards and the notices say for the terminal's process tools (shell_run with a session or a replace, and
// shell_stop): each row is on the card itself and named in her language, a stop's yes says «stop», and what is said
// outside the app (a push, the lock screen) says it stops something and never what the command was.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

process.env.FARO_LANG = 'en'

const { cardRows } = await import('../src/components/approval-model.ts')
const { fieldKey, fieldLabel } = await import('../src/components/approval-words.ts')
const { approvalWords } = await import('../src/api/notices/rules.ts')
const { default: es } = await import('../src/i18n/es/approvalCard.ts')
const { default: en } = await import('../src/i18n/en/approvalCard.ts')

const keysOf = (rows: readonly (readonly [string, string])[]) => rows.map(([k]) => k)

test('the rows of a stop are on the card itself, with the command it will end, not behind «Details»', () => {
  // What server/src/tools/mac.ts sends for shell_stop {session}, once it resolved what that session is.
  const r = cardRows({ Sesión: 'dev', Comando: 'npm run dev', Carpeta: '~/Faro/Trabajo/main' })
  assert.deepEqual(keysOf(r.run), ['Sesión', 'Comando', 'Carpeta'])
  assert.deepEqual(r.technical, [])
  for (const details of [{ Proceso: 'sh_1_abcd', Comando: 'npm run dev' }, { Alcance: 'all', Comando: 'npm run dev\nnode watch.js' }]) {
    const rows = cardRows(details)
    assert.deepEqual(keysOf(rows.run), Object.keys(details))
    assert.deepEqual(rows.technical, [])
  }
})

test('a replace says on the card which job it ends, once, and a standing trust keeps its own row where it was', () => {
  const run = cardRows({ Comando: 'node server.js', Carpeta: '~/Faro/Trabajo/main', Red: 'No network', Sesión: 'dev', Sustituye: 'sh_1_abcd: node server.js' })
  assert.deepEqual(keysOf(run.run), ['Comando', 'Carpeta', 'Red', 'Sesión', 'Sustituye'])
  assert.deepEqual(run.technical, [])
  // payment_trust already shows «Sustituye» among the terms of the trust: it is not drawn a second time.
  const trust = cardRows({ Sitio: 'tienda.example', 'Tope por compra': '50', Sustituye: 'la anterior' })
  const drawn = [...keysOf(trust.lead), ...keysOf(trust.run), ...keysOf(trust.technical)]
  assert.equal(drawn.filter((k) => k === 'Sustituye').length, 1)
})

test('every row of these cards is named in English', () => {
  for (const [key, label] of [['Sesión', 'Session'], ['Proceso', 'Process'], ['Alcance', 'Scope'], ['Sustituye', 'Replaces'], ['Comando', 'Command'], ['Carpeta', 'Folder']] as const) {
    assert.ok(fieldKey(key, 'shell_stop'), `«${key}» has a catalog key`)
    assert.equal(fieldLabel(key, 'shell_stop'), label)
  }
})

test('the yes of a stop says stop, not run', () => {
  assert.equal(es.siParalo, 'Sí, páralo')
  assert.equal(en.siParalo, 'Yes, stop it')
  // api/approvals.ts cannot be loaded outside the app (it reaches the native shell), so its table is read as text, as the
  // card of a client certificate does: a tool's own line is looked up before its category's «run it».
  const api = readFileSync(new URL('../src/api/approvals.ts', import.meta.url), 'utf8')
  assert.match(api, /\[\/\^shell_stop\$\/, 'approvalCard\.siParalo'\]/)
})

test('outside the app a stop says it stops something, never what the command was', () => {
  const run = approvalWords({ tool: 'shell_run', category: 'shell', tier: 2, action: {} }, 'Faro', '')
  const stop = approvalWords({ tool: 'shell_stop', category: 'shell', tier: 2, action: {} }, 'Faro', '')
  assert.equal(run.body, 'Run a command on your Mac')
  assert.equal(stop.body, 'Stop a command on your Mac')
  assert.notEqual(stop.body, run.body)
  assert.equal(approvalWords({ tool: 'shell_processes', category: 'shell', tier: 0, action: {} }, 'Faro', '').body, 'See the commands you left running on your Mac')
  // Anything else of the category keeps the general words, and so does an approval that does not name its tool.
  assert.equal(approvalWords({ category: 'shell', tier: 2, action: {} }, 'Faro', '').body, 'Run a command on your Mac')
})
