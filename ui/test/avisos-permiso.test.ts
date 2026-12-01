import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { localNotifications } from '../src/api/notices/local.ts'

/*
 * El permiso de avisos del iPhone: leerlo no puede quedarse esperando. Un plugin de Capacitor responde a cualquier
 * propiedad, también a `then`, así que una promesa resuelta con el plugin se quedaba esperando un `then()` nativo que
 * no existe: el iPhone nunca leía su permiso, no ofrecía «Avísame», no se lo decía a la Mac y no registraba su token.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const SETTLE_MS = 2000
const settles = <T>(p: Promise<T>) =>
  Promise.race([p.then((v) => ({ settled: true as const, v })), new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), SETTLE_MS))])

test('un plugin de Capacitor parece una promesa: entregado solo, la promesa que lo lleva nunca termina', async () => {
  const { LocalNotifications } = await import('@capacitor/local-notifications')
  assert.equal(typeof (LocalNotifications as unknown as { then?: unknown }).then, 'function')
})

test('las notificaciones locales llegan dentro de un objeto y se pueden usar', async () => {
  const r = await settles(localNotifications())
  assert.equal(r.settled, true)
  assert.ok(r.settled && typeof r.v.ln.checkPermissions === 'function')
})

test('el iPhone carga sus notificaciones locales solo a través de ese cargador', () => {
  const iphone = read('../src/api/notices/iphone.ts')
  assert.match(iphone, /from '\.\/local\.ts'/)
  assert.doesNotMatch(iphone, /import\('@capacitor\/local-notifications'\)/)
  for (const file of ['../src/api/notifications.ts', '../src/api/platform.ts'])
    assert.doesNotMatch(read(file), /\.then\(\(?\w+\)? => \w+\.LocalNotifications\)/, file)
})

test('cada conexión le vuelve a decir a la Mac el permiso de este aparato', () => {
  const notices = read('../src/api/notifications.ts')
  const ready = notices.slice(notices.indexOf("case 'ready':"), notices.indexOf("case 'notification':"))
  assert.match(ready, /reported = undefined[\s\S]*checkPermission\(\)\.then\(lockScreenReady\)/)
})
