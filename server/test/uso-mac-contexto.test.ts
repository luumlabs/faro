import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EngineError, MAC_NOTE, explain, macContextLine, noteMacAccess, resetMacAccessNotices } from '../src/tools/computer.ts'

/*
 * The Mac without Accessibility (docs/auditoria-ui/05 A1): every mac_ui failed all day, in every conversation, and
 * after each restart the first agent asked her again. Now, while the permission is known to be
 * missing, one line in the turn's <contexto> says so (no step lost on it, nothing asked again), and when she was asked
 * is kept in the settings, so a restart does not ask again. Nothing here starts the helper or prompts macOS.
 */

after(() => resetMacAccessNotices())

/** The settings store as tools see it, in memory. */
function settings() {
  const map = new Map<string, unknown>()
  return { map, setting: <T>(k: string, d: T) => (map.has(k) ? (map.get(k) as T) : d), setSetting: (k: string, v: unknown) => void map.set(k, structuredClone(v)) }
}

test('the Mac line: only for an agent with the Mac, and only while Accessibility is known to be missing', () => {
  resetMacAccessNotices()
  const db = settings()
  const hands = { tools: ['memory', 'mac', 'apps'] }
  const web = { tools: ['memory', 'web', 'browser'] }
  // Not known yet (nothing tried, nobody asked): nothing said, nothing checked.
  assert.equal(macContextLine({ db }, hands), undefined)
  noteMacAccess(false)
  assert.equal(macContextLine({ db }, hands), MAC_NOTE)
  assert.match(MAC_NOTE, /falta Accesibilidad\. Abrir apps sí funciona; leer y pulsar dentro, no\. Ya se le pidió: no lo intentes ni lo pidas\./)
  assert.equal(macContextLine({ db }, web), undefined, 'an agent without the Mac hears nothing about it')
  // She switched it on: the next turn says nothing.
  noteMacAccess(true)
  assert.equal(macContextLine({ db }, hands), undefined)
  assert.equal(macContextLine(undefined, undefined), undefined)
})

test('a step refused for Accessibility makes the line appear for the next turns', () => {
  resetMacAccessNotices()
  const db = settings()
  explain(new EngineError('no AX', 'no_accessibility'), db)
  assert.equal(macContextLine({ db }, { tools: ['mac'] }), MAC_NOTE)
})

test('when she was asked survives a restart: the first agent after it does not ask her again', () => {
  resetMacAccessNotices()
  const db = settings()
  const first = explain(new EngineError('no AX', 'no_accessibility'), db)
  assert.match(first.message, /Pídeselo a tu persona UNA sola vez/)
  const saved = db.map.get('mac.accessAskedAt') as Record<string, number>
  assert.ok(saved?.no_accessibility > 0, 'kept in the settings')
  // Faro restarts: everything in memory is gone, the settings are not.
  resetMacAccessNotices()
  const again = explain(new EngineError('no AX', 'no_accessibility'), db)
  assert.match(again.message, /Ya se le pidió a tu persona hace \d+ min: no se lo vuelvas a pedir/)
  assert.doesNotMatch(again.message, /UNA sola vez/)
  // A request long ago (past the window) is made again.
  resetMacAccessNotices()
  db.setSetting('mac.accessAskedAt', { no_accessibility: Date.now() - 13 * 3_600_000 })
  assert.match(explain(new EngineError('no AX', 'no_accessibility'), db).message, /UNA sola vez/)
  // A value from the future (a clock that jumped) is not trusted.
  resetMacAccessNotices()
  db.setSetting('mac.accessAskedAt', { no_accessibility: Date.now() + 3_600_000 })
  assert.match(explain(new EngineError('no AX', 'no_accessibility'), db).message, /UNA sola vez/)
})

test('a step the background driver turned away before sending it says so, with what to try, in her language', () => {
  const said = explain(new EngineError('step 1 (key): cua-driver refused the step before sending it (same_pid_keyboard_ambiguity: process-scoped key events could mutate a sibling window)', 'cua_refused', 0)).message
  assert.match(said, /^Paso 1: Ese paso no se envió: el control en segundo plano no pudo dirigirlo a esa ventana sin riesgo \(same_pid_keyboard_ambiguity\)\. Vuelve a leer la app y hazlo sobre un elemento \[N\]; si de verdad hace falta, repítelo con foreground: true/)
})

test('a field with a password the Cofre wrote: the fact and where she can do it, never the restart quarantine', () => {
  const said = explain(new EngineError('step 2 (key): that field holds a password Faro wrote for her', 'private_field', 1)).message
  assert.match(said, /^Paso 2: Ese campo tiene una contraseña que el Cofre escribió para tu persona: su texto no se copia, no se corta ni se busca\. Ella puede hacerlo desde la vista en vivo\./)
  assert.doesNotMatch(said, /reiniciara|se cierre/)
})

test('a terminal command cut at its time limit says so; an AppleScript to an app, also why and what to use instead', async () => {
  const { cutNote } = await import('../src/tools/mac.ts')
  const killed = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM', code: null })
  assert.match(cutNote(`osascript -e 'tell application "Safari" to count windows'`, killed)!, /^Se cortó a los 2 minutos sin terminar\. Un AppleScript que habla con una app se queda esperando si macOS le pide permiso a tu persona .* usa las mac_\*/)
  assert.equal(cutNote('sleep 500', killed), 'Se cortó a los 2 minutos sin terminar.')
  assert.equal(cutNote(`osascript -e 'return 42'`, Object.assign(new Error('exit 1'), { code: 1 })), undefined, 'an ordinary failure says its exit code, as before')
})
