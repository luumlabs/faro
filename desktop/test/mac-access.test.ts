import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { manualFix, parsePermissions, resetArgs } from '../src/mac-access-core.ts'

/*
 * «Dar acceso a tu Mac» (src/mac-access-core.ts): whose row in System Settings decides for macctl, and «Reparar»,
 * which may only ever take Faro's own row out of one list.
 */

describe('whose permission macOS checks', () => {
  test('the helper says which app it is, and whether that is this process', () => {
    const out = JSON.stringify({ accessibility: false, screenRecording: true, responsible: { pid: 4242, name: 'Faro', bundleId: 'com.faro.desktop', path: '/Applications/Faro.app', adhoc: false } })
    const mine = parsePermissions(out, 4242)!
    assert.deepEqual([mine.accessibility, mine.screenRecording, mine.app?.bundleId, mine.mismatch], [false, true, 'com.faro.desktop', false])
    assert.equal(parsePermissions(out, 1)!.mismatch, true, 'started from another app: that other row decides')
    assert.equal(parsePermissions('{"accessibility":true,"screenRecording":false}', 1)!.app, undefined, 'an older helper still reads')
    assert.equal(parsePermissions('not json', 1), undefined)
  })

  // The real helper, when it is built: started by this Node process, it reports the app at the top of the chain
  // (the terminal or app that started the tests), never itself and never Node unless Node is that app.
  const bin = resolve(import.meta.dirname, '../../native/macctl/bin/macctl')
  test('the built helper reports the responsible app, not itself', { skip: process.platform !== 'darwin' || !existsSync(bin) }, () => {
    const parsed = parsePermissions(execFileSync(bin, ['permissions'], { encoding: 'utf8', timeout: 5000 }), process.pid)
    assert.ok(parsed?.app, 'macctl permissions names the responsible app')
    assert.doesNotMatch(parsed!.app!.path, /macctl$/)
  })
})

describe('«Reparar»', () => {
  test('only one list, only one bundle id', () => {
    assert.deepEqual(resetArgs('accessibility', 'com.faro.desktop'), ['reset', 'Accessibility', 'com.faro.desktop'])
    assert.deepEqual(resetArgs('screen', 'com.faro.desktop'), ['reset', 'ScreenCapture', 'com.faro.desktop'])
    // Never every app's rows, never another list, never something that is not a bundle id.
    for (const id of [undefined, null, '', 'All', '-h', 'com', '../x', 'com.faro.desktop; rm -rf ~', 'a b.c'])
      assert.equal(resetArgs('accessibility', id), undefined, String(id))
    assert.equal(resetArgs('camera', 'com.faro.desktop'), undefined)
    assert.equal(resetArgs('All', 'com.faro.desktop'), undefined)
  })

  test('by hand: remove the old row with − and let Faro add itself again', () => {
    assert.match(manualFix('accessibility'), /Accesibilidad, selecciona Faro, quítalo con − y vuelve a pulsar «Dar acceso»/)
    assert.match(manualFix('screen', 'Electron'), /Grabación de pantalla.*selecciona Electron/)
  })
})
