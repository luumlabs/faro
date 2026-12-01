import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

/*
 * The iPhone is never left without a way out of a Mac it cannot reach (audit of 13 Nov 2026):
 *   - its private network needs her (the key expired, the device was removed or awaits approval, Faro was installed
 *     again and its pairing came back from the Keychain): the screen says what to do, offers Tailscale's sign-in, and
 *     another Mac — retrying alone only ever landed on «No llego a tu Mac» again;
 *   - a Mac that never answers (gone, replaced, renamed in the tailnet): «Encendiendo el faro…» offers, after a while,
 *     to retry or to pair with another Mac;
 *   - «Desconectar» in Ajustes asks the Mac to forget this device, briefly, and unpairs it here whatever the answer.
 */

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('the private network needing her has its own screen: the sign-in, the approval, and another Mac', () => {
  const app = read('src/App.tsx')
  assert.match(app, /const \{ phase, retry, tailnet, leave \} = useBoot\(\)/)
  assert.match(app, /if \(phase === 'tailnet'\) return <TailnetNeeds status=\{tailnet\} onRetry=\{retry\} onLeave=\{leave\} \/>/)
  const screen = app.slice(app.indexOf('function TailnetNeeds('), app.indexOf('const STALL_MS'))
  // Tailscale gave a sign-in: the button opens it (the status listener boots again once the node runs).
  assert.match(screen, /if \(authURL\)[\s\S]{0,120}<Waiting line=\{t\('bienvenida\.etapaSesion'\)\}>[\s\S]{0,120}onClick=\{\(\) => openExternal\(authURL\)\}[\s\S]{0,80}t\('bienvenida\.iniciarSesion'\)/)
  // Awaiting approval: where to approve it, and a retry.
  assert.match(screen, /status\?\.state === 'needsMachineAuth'[\s\S]{0,120}<Waiting line=\{t\('bienvenida\.etapaAprobar'\)\} onRetry=\{onRetry\}>[\s\S]{0,60}t\('ui\.apruebaEnTailscale'\)/)
  // Every one of them, and the failure, offers another Mac.
  assert.equal(screen.match(/<OtherMac onLeave=\{onLeave\} \/>/g)?.length, 3)
  assert.match(app, /if \(phase === 'failed'\)\n\s+return \(\n\s+<Waiting line=\{t\('ui\.sinConexion'\)\} onRetry=\{retry\}>\n\s+<OtherMac onLeave=\{leave\} \/>/)
  // Only the iPhone pairs: on the Mac the way out is not drawn.
  assert.match(app, /function OtherMac\(\{ onLeave \}: \{ onLeave: \(\) => void \}\) \{\n\s+return platform === 'mobile' \?/)
})

test('lighting up for too long on the iPhone offers a retry and another Mac', () => {
  const app = read('src/App.tsx')
  assert.match(app, /const STALL_MS = 15_000/)
  assert.match(app, /const waitsForBase = platform === 'mobile' \|\| platform === 'linux'/)
  assert.match(app, /const lighting = waitsForBase && \(phase === 'boot' \|\| \(phase === 'ready' && \(!ready \|\| conn !== 'online' \|\| syncing\)\)\)/)
  assert.match(app, /const timer = setTimeout\(\(\) => setStalled\(true\), STALL_MS\)/)
  assert.match(app, /<Waiting line=\{t\('ui\.conectando'\)\} onRetry=\{stalled \? retry : undefined\}>\n\s+\{stalled && <OtherMac onLeave=\{leave\} \/>\}/)
})

test('going to another Mac stops everything that would boot the saved pairing behind the pairing screen', () => {
  const boot = read('src/api/boot.ts')
  const leave = boot.slice(boot.indexOf('const leave = () => {'), boot.indexOf('const retry = () => {'))
  assert.match(leave, /left\.current = true/)
  assert.match(leave, /statusSub\.current\?\.remove\(\)[\s\S]*statusSub\.current = null/)
  assert.match(leave, /detachClient\(\)\n\s+setPhase\(platform === 'mobile' \? 'unpaired' : 'dev'\)/)
  assert.match(boot, /'forwarderClosed', \(\) => \{\s+if \(left\.current\) return/)
  // Pairing (Pair's onPaired) and «Reintentar» go back to the saved one.
  assert.match(boot, /const retry = \(\) => \{\n\s+left\.current = false\n\s+void boot\(\)/)
})

test('«Desconectar» unpairs this device even when the Mac does not answer, and says the Mac still lists it', () => {
  const screen = read('src/ajustes/Iphone.tsx')
  const act = screen.slice(screen.indexOf('export function ThisConnection('))
  assert.match(screen, /const FORGET_MS = 5000/)
  assert.match(act, /const forgot = Promise\.resolve\(\)\.then\(\(\) => api\(\)\.post\('\/api\/devices\/me\/forget'\)\)\.then\(\(\) => true, \(\) => false\)/)
  assert.match(act, /const heard = await Promise\.race\(\[forgot, new Promise<boolean>\(\(r\) => setTimeout\(\(\) => r\(false\), FORGET_MS\)\)\]\)\n\s+await forgetPairing\(\)\n\s+if \(heard\) location\.reload\(\)\n\s+else setUnheard\(true\)/)
  assert.match(act, /t\('ajustes\.macNoSeEntero'\)/)
})

test('the words are there in both languages', () => {
  for (const cat of [es, en] as any[]) {
    for (const key of ['unirConOtraMac', 'apruebaEnTailscale', 'sinConexion', 'conectando']) assert.ok(cat.ui[key], `ui.${key}`)
    assert.ok(cat.ajustes.macNoSeEntero.includes('{device}'))
    for (const key of ['etapaSesion', 'etapaAprobar', 'iniciarSesion', 'seguir']) assert.ok(cat.bienvenida[key], `bienvenida.${key}`)
  }
})
