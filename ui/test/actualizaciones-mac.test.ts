import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { macEntryWords, updateWords, type UpdateState } from '../src/ajustes/logic.ts'
import { readTap, readTarget } from '../src/api/notices/rules.ts'
import { updateNotice, watchMacUpdates, type MacUpdatesBridge, type UpdateNotice } from '../src/api/updates.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  }
}

function fakeBridge(initial: UpdateState) {
  let state = initial
  const subs = new Set<(s: UpdateState) => void>()
  let installs = 0
  let checks = 0
  const bridge: MacUpdatesBridge = {
    state: async () => state,
    check: async () => {
      checks++
      return state
    },
    install: async () => {
      installs++
      state = { ...state, status: 'downloading', progress: { received: 50, total: 100 } }
      subs.forEach((cb) => cb(state))
      return state
    },
    onState: (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
  }
  return {
    bridge,
    push: (next: UpdateState) => {
      state = next
      subs.forEach((cb) => cb(state))
    },
    get installs() {
      return installs
    },
    get checks() {
      return checks
    },
  }
}

test('una actualización desde GitHub en macOS tiene aviso propio y lleva a Ajustes › Esta Mac', () => {
  const current = { version: '0.1.0', build: 1 }
  assert.equal(updateNotice(null), null)
  assert.equal(updateNotice({ status: 'current', current }), null)

  const offer: UpdateState = {
    status: 'available',
    current,
    available: { version: '0.2.0', build: 5, notes: 'Reconexión rápida' },
  }
  const n = updateNotice(offer)
  assert.deepEqual(n, {
    key: 'mac:0.2.0+5',
    id: 'faro-update',
    title: 'Hay una versión nueva de Faro',
    body: 'La versión 0.2.0 está lista para actualizar.',
    tap: { target: { kind: 'settings', level: 'mac' } },
  })

  // Una versión que ya falló antes o una ejecución de desarrollo no molestan solas.
  assert.equal(updateNotice({ ...offer, failedBefore: true }), null)
  assert.equal(updateNotice({ ...offer, blocked: 'dev' }), null)
  // Si está en un volumen de solo lectura o translocada, avisa sin prometer instalar sola.
  assert.equal(updateNotice({ ...offer, blocked: 'readOnly' })?.body, 'Hay una versión nueva (0.2.0), pero esta copia no puede instalarla sola.')

  // Tras actualizar y reiniciar, confirma una vez la versión instalada.
  const installed = updateNotice({ status: 'current', current: { version: '0.2.0', build: 5 }, updatedFrom: '0.1.0' })
  assert.deepEqual(installed, {
    key: 'mac-installed:0.2.0+5',
    id: 'faro-updated',
    title: 'Faro se actualizó',
    body: 'Ahora tienes la versión 0.2.0.',
    tap: { target: { kind: 'settings', level: 'mac' } },
  })
})

test('watchMacUpdates anuncia cada versión nueva una sola vez, calla si Esta Mac ya está abierta y reintenta si estaba oculta sin permiso', async () => {
  const storage = memoryStorage()
  const current = { version: '0.1.0', build: 1 }
  const { bridge, push } = fakeBridge({ status: 'current', current })
  const announced: UpdateNotice[] = []
  let viewing = false
  let allow = true

  const onAnnounce = (n: UpdateNotice) => {
    if (!allow) return false
    announced.push(n)
    return true
  }

  const stop = watchMacUpdates(onAnnounce, { bridge, storage, visible: () => true, viewing: () => viewing })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(announced.length, 0)

  // Llega 0.2.0 desde GitHub: se anuncia una vez.
  const v2: UpdateState = { status: 'available', current, available: { version: '0.2.0', build: 2 } }
  push(v2)
  assert.equal(announced.length, 1)
  assert.equal(announced[0]?.body, 'La versión 0.2.0 está lista para actualizar.')

  // Repeticiones del mismo estado o volver a montar no repiten el aviso.
  push(v2)
  assert.equal(announced.length, 1)
  stop()

  const stop2 = watchMacUpdates(onAnnounce, { bridge, storage, visible: () => true, viewing: () => viewing })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(announced.length, 1)

  // Si ella misma está mirando Ajustes › Esta Mac cuando sale 0.3.0, se da por vista sin doblar aviso arriba.
  viewing = true
  push({ status: 'available', current, available: { version: '0.3.0', build: 3 } })
  assert.equal(announced.length, 1)
  viewing = false
  push({ status: 'available', current, available: { version: '0.3.0', build: 3 } })
  assert.equal(announced.length, 1)

  // Si llega 0.4.0 en segundo plano sin permiso del sistema (allow = false), queda pendiente hasta volver al frente.
  allow = false
  const v4: UpdateState = { status: 'available', current, available: { version: '0.4.0', build: 4 } }
  push(v4)
  assert.equal(announced.length, 1)
  allow = true
  push(v4)
  assert.equal(announced.length, 2)
  assert.equal(announced[1]?.key, 'mac:0.4.0+4')
  stop2()
})

test('la portada de Ajustes, el menú de macOS y el toque del aviso llevan directo a Esta Mac para actualizar', () => {
  const current = { version: '0.1.0', build: 1 }
  const offer: UpdateState = { status: 'available', current, available: { version: '0.2.0', build: 2 } }

  // En la primera hoja de Ajustes, «Esta Mac» anuncia la versión disponible.
  assert.equal(macEntryWords(false, null), 'Permisos, arranque y actualizaciones')
  assert.equal(macEntryWords(false, offer), 'Hay una versión nueva: 0.2.0.')
  assert.equal(macEntryWords(true, offer), 'Falta darme acceso')
  assert.deepEqual(updateWords(offer), { line: 'Hay una versión nueva: 0.2.0.', action: 'install' })

  // El destino del aviso conserva el nivel «mac» sin aceptar secciones viejas o arbitrarias.
  assert.deepEqual(readTarget({ kind: 'settings', level: 'mac' }), { kind: 'settings', level: 'mac' })
  assert.deepEqual(readTarget({ kind: 'settings', section: 'connections' }), { kind: 'settings' })
  assert.deepEqual(readTap({ target: { kind: 'settings', level: 'mac' } }), { target: { kind: 'settings', level: 'mac' } })

  // El menú «Buscar actualizaciones…» y el icono de la barra («settings:actualizaciones») abren «Esta Mac».
  const shell = read('../src/api/shell.ts')
  assert.match(shell, /target === 'settings:actualizaciones' \|\| target === 'settings:mac'\)\s*return 'mac'/)
  assert.match(shell, /if \(to === 'settings'\) openSettings\(settingsLevelOf\(raw\)\)/)

  // App.tsx admite el nivel 'mac' y permite saltar a él aunque Ajustes ya estuviera abierto.
  const app = read('../src/App.tsx')
  assert.match(app, /level === 'mac'/)
  assert.match(app, /<Ajustes start=\{settingsStart\} jump=\{settingsJump\}/)

  // Ajustes › Esta Mac conecta actualizar y volver a la versión anterior con faroDesktop.updates.
  const ajustes = read('../src/views/Ajustes.tsx')
  assert.match(ajustes, /useMacUpdate\(true\)/)
  assert.match(ajustes, /updates!\.install\(\)/)
  assert.match(ajustes, /updates!\.rollback!\(\)/)
})
