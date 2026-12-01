/*
 * Faro's iOS app runs on the iPhone and on the iPad. What it says about the device in her hands names that one
 * («Conecta este iPad con tu base Faro»), and what the Mac, the server and the app say about the devices she connects
 * names both («Tu iPhone o iPad»): she set Faro up on an iPad and Ajustes only spoke of connecting an iPhone.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceName } from '../src/api/device.ts'
import { device, t, tIn } from '../src/i18n/index.ts'
import type { Msg } from '../src/i18n/core.ts'
import uiEs from '../src/i18n/es/index.ts'
import uiEn from '../src/i18n/en/index.ts'
import serverEs from '../../server/src/i18n/es/index.ts'
import serverEn from '../../server/src/i18n/en/index.ts'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'

test('the iOS app knows whether it is on an iPhone or an iPad', () => {
  assert.equal(deviceName({ native: true, userAgent: IPHONE, maxTouchPoints: 5 }), 'iPhone')
  assert.equal(deviceName({ native: true, userAgent: IPAD, maxTouchPoints: 5 }), 'iPad')
  assert.equal(deviceName({ native: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel)', maxTouchPoints: 5 }), 'Android')
  // An iPad that asks for desktop pages says it is a Macintosh: the touch screen gives it away.
  assert.equal(deviceName({ native: true, userAgent: MAC, maxTouchPoints: 5 }), 'iPad')
  assert.equal(deviceName({ native: true, userAgent: MAC, maxTouchPoints: 0 }), 'iPhone')
  assert.equal(deviceName({ native: true, userAgent: MAC, maxTouchPoints: 1 }), 'iPhone')
  assert.equal(deviceName({ native: true, userAgent: '', maxTouchPoints: 0 }), 'iPhone')
})

test('outside the iOS app nothing says «este {device}»: the Mac and a browser tab are «iPhone»', () => {
  assert.equal(deviceName({ native: false, userAgent: MAC, maxTouchPoints: 0 }), 'iPhone')
  assert.equal(deviceName({ native: false, userAgent: IPAD, maxTouchPoints: 5 }), 'iPhone', 'a browser tab on an iPad is not the app')
  assert.equal(deviceName({ native: false, userAgent: MAC, maxTouchPoints: 5 }), 'iPhone')
  assert.equal(device, 'iPhone', 'and so is node')
})

test('every message has {device} without being handed it', () => {
  assert.equal(t('bienvenida.conecta'), 'Conecta este iPhone con tu base Faro')
  assert.equal(t('ajustes.unidoA', { mac: 'faro-mac' }), 'Este iPhone está conectado con tu base Faro (faro-mac).', 'beside the holes a caller fills')
  assert.equal(tIn('en', 'ajustes.desconectar'), 'Disconnect this iPhone')
  // What an iPad reads: the same messages with its name in the hole.
  assert.equal(t('bienvenida.conecta', { device: 'iPad' }), 'Conecta este iPad con tu base Faro')
  assert.equal(tIn('en', 'bienvenida.etapaLlave', { device: 'iPad' }), 'Making this iPad’s key…')
  assert.equal(t('platform.faceIdEstaBloqueadoPor', { device: 'iPad' }), 'Face ID está bloqueado por demasiados intentos. Desbloquea el iPad con tu código y vuelve a intentarlo.')
})

type Catalog = Record<string, Record<string, Msg>>
const texts = (m: Msg): string[] => (typeof m === 'string' ? [m] : Object.values(m))
/** `ns.key` of a message that is about the iPhone alone (something only an iPhone has). None today. */
const ONLY_IPHONE: string[] = []

test('no message names the iPhone alone: «este {device}» on the device, «iPhone o iPad» about the ones she connects', () => {
  const alone: string[] = []
  for (const [lang, catalog] of Object.entries({ es: uiEs, en: uiEn } as Record<string, Catalog>))
    for (const [ns, msgs] of Object.entries(catalog))
      for (const [k, m] of Object.entries(msgs))
        if (!ONLY_IPHONE.includes(`${ns}.${k}`) && texts(m).some((s) => /iPhone/i.test(s) && !/iPad/.test(s))) alone.push(`${lang}.${ns}.${k}`)
  assert.deepEqual(alone, [])
})

test('whoever sends her to that page of Ajustes calls it by the name it has there', () => {
  for (const [lang, ui, server, quoted] of [
    ['es', uiEs, serverEs, (s: string) => `«${s}»`],
    ['en', uiEn, serverEn, (s: string) => `“${s}”`],
  ] as const) {
    const entry = ui.ajustes.tuIphone
    assert.equal(entry, lang === 'es' ? 'Dispositivos móviles' : 'Mobile devices')
    // The pairing screen of the device: where the code is, on the Mac.
    assert.ok(ui.bienvenida.dondeCodigo.includes(quoted(entry)), `${lang}: ${ui.bienvenida.dondeCodigo}`)
    // The server's fixes and notices: «Ajustes › Tu iPhone o iPad».
    const sent = Object.values(server as Catalog).flatMap((msgs) => Object.values(msgs).flatMap(texts)).filter((s) => s.includes('› ' + entry))
    assert.ok(sent.length >= 4, lang)
    for (const s of sent) assert.match(s, new RegExp(`› ${entry}(?![\\p{L} ])`, 'u'), `${lang}: ${s}`)
  }
})
