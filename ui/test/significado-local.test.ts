import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { meaningAbout, meaningLabel, meaningLine, meaningPatch, type LocalMeaning } from '../src/ajustes/significado.ts'
import { healthAct } from '../src/components/health.ts'

/*
 * «Buscar por significado en esta Mac» in Ajustes › Modelo de IA (in Spanish), before it is drawn and as it is written:
 *   - the one thing there is to do in each state: turn it on, cancel while it comes down, try again when it failed,
 *     turn it off, remove the model when it is off; «no disponible» on a Mac that cannot run it; nothing pressed before
 *     it is known;
 *   - its size is said before she turns it on, and what it does: her memory searched by meaning, nothing leaving the Mac;
 *   - on the iPhone or iPad it speaks of «tu Mac»; the switch saves the setting `localEmbeddings`, as the agent does;
 *   - the health board's notice about it leads to this page.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const status = (s: Partial<LocalMeaning> = {}): LocalMeaning => ({ supported: true, on: false, installed: false, state: 'off', bytes: 634_553_760, inUse: false, ...s })

test('each state has its one thing to do, and nothing is claimed before it is known', () => {
  assert.deepEqual(meaningLine(undefined), { state: 'reading' })
  // A server that does not know of it (it could not be read): no line at all.
  assert.equal(meaningLine(null), null)
  assert.deepEqual(meaningLine(status({ supported: false, state: 'unsupported' })), { state: 'unsupported' })
  assert.deepEqual(meaningLine(status()), { state: 'off', installed: false })
  assert.deepEqual(meaningLine(status({ installed: true })), { state: 'off', installed: true })
  const coming = meaningLine(status({ on: true, state: 'downloading', installing: { received: 234_784_892, total: 634_553_760 } }))
  assert.equal(coming?.state, 'downloading')
  assert.match((coming as { progress: string }).progress, /^37\s%$/)
  // On, before the first bytes: 0 %, never a number that means nothing.
  assert.match((meaningLine(status({ on: true, state: 'downloading' })) as { progress: string }).progress, /^0\s%$/)
  assert.deepEqual(meaningLine(status({ on: true, installed: true, state: 'checking' })), { state: 'checking' })
  assert.deepEqual(meaningLine(status({ on: true, installed: true, state: 'ready', inUse: true })), { state: 'ready', inUse: true })
  assert.deepEqual(meaningLine(status({ on: true, installed: true, state: 'ready' })), { state: 'ready', inUse: false })
  assert.deepEqual(meaningLine(status({ on: true, state: 'failed', error: 'No pude descargar el modelo de búsqueda por significado.' })), { state: 'failed' })
})

test('its size is said before she turns it on, with what it does and when it is used', () => {
  const about = meaningAbout(634_553_760)
  assert.match(about, /bge-m3 \(635 MB, gratuito\)/)
  assert.match(about, /por lo que significa/)
  assert.match(about, /nada sale de tu Mac/)
  assert.match(about, /cuando el modelo con el que pienso no puede hacerlo/)
})

test('on the Mac it is «esta Mac»; on the iPhone or iPad, «tu Mac»; the switch saves the same setting the agent changes', () => {
  assert.equal(meaningLabel(true), 'Buscar por significado en esta Mac')
  assert.equal(meaningLabel(false), 'Buscar por significado en tu Mac')
  assert.deepEqual(meaningPatch(true), { localEmbeddings: true })
  assert.deepEqual(meaningPatch(false), { localEmbeddings: false })
})

test('as it is written: one line under «Memoria» in Modelo de IA, hidden whole when unreadable, kept live by the server, with each state’s one action', () => {
  const modelo = read('ajustes/Modelo.tsx')
  assert.match(modelo, /<Significado \/>/)
  assert.doesNotMatch(modelo, /ajustes\.memoria/, 'the section heading lives inside Significado so it never stands empty')
  const page = read('ajustes/Significado.tsx')
  assert.match(page, /if \(!line\) return null[\s\S]*?<Section label=\{t\('ajustes\.memoria'\)\}>/)
  // Read when the page opens and kept by what the server announces; read again when a setting changes.
  assert.match(page, /\.get<LocalMeaning>\('\/api\/embeddings\/local'\)/)
  assert.match(page, /e\?\.type === 'embeddings\.local' && e\.status/)
  assert.match(page, /\}, \[epoch, settings\]\)/)
  // Cancelling while it comes down and trying again are the setting, off and on; removing is its own route.
  assert.match(page, /line\.state === 'downloading'[\s\S]*?onClick=\{\(\) => choose\(false\)\}[\s\S]*?ajustes\.cancelar/)
  assert.match(page, /line\.state === 'failed'[\s\S]*?onClick=\{\(\) => choose\(true\)\}[\s\S]*?ajustes\.reintentar/)
  assert.match(page, /line\.installed \? <Remove busy=\{busy\} onRemove=\{\(\) => void run\(async \(\) => set\(await api\(\)\.del<LocalMeaning>\('\/api\/embeddings\/local'\)\)\)\} \/>/)
  // Why it failed, under the line, in the server's words.
  assert.match(page, /<Fail>\{failed \|\| \(line\.state === 'failed' \? status\?\.error : undefined\)\}<\/Fail>/)
})

test('the notice that her Mac can search by meaning leads to Modelo de IA, where this line is', () => {
  assert.deepEqual(healthAct('embeddings', true, true), { kind: 'settings', level: 'modelo' })
  assert.deepEqual(healthAct('embeddings', false, false), { kind: 'settings', level: 'modelo' })
})
