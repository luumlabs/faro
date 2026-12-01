import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EngineError, explain } from '../src/tools/computer.ts'

test('cua_refused diagnostics name the covering app (never its window title) and the target window state while keeping the base Spanish prefix', () => {
  const err = new EngineError(
    'step 1 (click): cua-driver refused the step before sending it (off_space_or_ax_unresolved: window occluded)',
    'cua_refused',
    0,
    [],
    {
      refusalCode: 'off_space_or_ax_unresolved',
      userActive: true,
      target: {
        app: 'Google Chrome',
        bundleId: 'com.google.Chrome',
        windowTitle: 'Portal Bancario',
        minimized: false,
        hidden: false,
        frontmost: false,
        onScreen: true,
      },
      coveredBy: {
        app: 'Slack',
        bundleId: 'com.tinyspeck.slackmacgap',
        windowTitle: 'General',
        layer: 0,
        isOverlay: false,
      },
    },
  )
  const explained = explain(err)
  assert.match(explained.message, /^Paso 1: Ese paso no se envió: el control en segundo plano no pudo dirigirlo a esa ventana sin riesgo \(off_space_or_ax_unresolved\)\./)
  assert.match(explained.message, /Slack/)
  assert.doesNotMatch(explained.message, /General/)
  assert.match(explained.message, /Google Chrome/)
  assert.match(explained.message, /usando la Mac/)
})

test('cua_refused diagnostics explain minimized or hidden target windows clearly', () => {
  const err = new EngineError(
    'cua-driver refused the step before sending it (minimized_or_hidden_window: window minimized)',
    'cua_refused',
    undefined,
    undefined,
    {
      refusalCode: 'minimized_or_hidden_window',
      userActive: false,
      target: {
        app: 'Safari',
        bundleId: 'com.apple.Safari',
        windowTitle: 'Reserva',
        minimized: true,
        hidden: false,
        frontmost: false,
        onScreen: false,
      },
    },
  )
  const explained = explain(err)
  assert.match(explained.message, /Safari/)
  assert.match(explained.message, /minimizada/)
  assert.match(explained.message, /mac_open_app/)
})

test('covered by another app diagnostics translate into Spanish with the exact covering app (never its window title) and target state', () => {
  const err = new EngineError(
    'step 2 (click): the point is covered by another app (Finder); read the window before trying again',
    'action_failed',
    1,
    [{ action: 'wait' }],
    {
      coveredBy: {
        app: 'Finder',
        bundleId: 'com.apple.finder',
        windowTitle: 'Descargas',
        layer: 0,
        isOverlay: false,
      },
      target: {
        app: 'TextEdit',
        bundleId: 'com.apple.TextEdit',
        windowTitle: 'Borrador.txt',
        minimized: false,
        hidden: false,
        frontmost: true,
        onScreen: true,
      },
    },
  )
  const explained = explain(err)
  assert.match(explained.message, /^Paso 2:/)
  assert.match(explained.message, /tapado por Finder mientras TextEdit/)
  assert.doesNotMatch(explained.message, /Descargas|Borrador/)
  assert.match(explained.message, /TextEdit/)
  assert.match(explained.message, /element/)
  assert.match(explained.message, /1 pasos anteriores sí se hicieron/)

  // Private / denied covering app omits window title even if present
  const sensitiveErr = new EngineError(
    'the point is covered by another app; read the window before trying again',
    'action_failed',
    undefined,
    undefined,
    {
      coveredBy: {
        app: '1Password',
        bundleId: 'com.1password.1password',
        redactedTitle: true,
        layer: 3,
        isOverlay: true,
      },
      target: {
        app: 'Google Chrome',
        onScreen: true,
        frontmost: false,
      },
    },
  )
  const sensitive = explain(sensitiveErr)
  assert.match(sensitive.message, /tapado por 1Password/)
  assert.match(sensitive.message, /flotante/)

  // Private messaging apps with redactedTitle never leak raw titles even if supplied
  const waErr = new EngineError(
    'the point is covered by another app (WhatsApp); read the window before trying again',
    'action_failed',
    undefined,
    undefined,
    {
      coveredBy: {
        app: 'WhatsApp',
        bundleId: 'desktop.WhatsApp',
        windowTitle: 'Tu código privado 918273',
        redactedTitle: true,
        layer: 0,
        isOverlay: false,
      },
      target: {
        app: 'Telegram',
        bundleId: 'org.telegram.desktop',
        minimized: false,
        hidden: true,
        onScreen: false,
      },
    },
  )
  const waExplained = explain(waErr)
  assert.match(waExplained.message, /tapado por WhatsApp/)
  assert.doesNotMatch(waExplained.message, /918273/)
  assert.match(waExplained.message, /oculta/)
})
