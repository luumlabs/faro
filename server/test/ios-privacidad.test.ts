import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
 * What the iPhone app declares to iOS and to App Store Connect: a share sheet that offers «Guardar imagen» needs the
 * photo-library purpose string (without it iOS ends the app), and the Go runtime inside TailscaleKit uses two
 * «required reason» APIs that the app's manifest and the framework's own must name (ITMS-91053).
 */

const root = join(import.meta.dirname, '..', '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const app = 'mobile/ios/App/App'

test('the app says why it adds pictures to Photos, in the plist and in both languages', () => {
  for (const p of [`${app}/Info.plist`, `${app}/es.lproj/InfoPlist.strings`, `${app}/en.lproj/InfoPlist.strings`]) {
    assert.match(read(p), /NSPhotoLibraryAddUsageDescription/, p)
  }
})

test('the app and the TailscaleKit framework declare the boot clock and file timestamps, with their reasons', () => {
  for (const p of [`${app}/PrivacyInfo.xcprivacy`, 'native/ios/TailscaleKit.PrivacyInfo.xcprivacy']) {
    const s = read(p)
    assert.match(s, /NSPrivacyAccessedAPICategorySystemBootTime<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>35F9\.1/, p)
    assert.match(s, /NSPrivacyAccessedAPICategoryFileTimestamp<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>C617\.1/, p)
  }
  assert.match(read(`${app}/PrivacyInfo.xcprivacy`), /NSPrivacyAccessedAPICategoryUserDefaults/)
})

test('the framework build copies its manifest into every slice', () => {
  assert.match(read('native/ios/build-tailscalekit.sh'), /TailscaleKit\.PrivacyInfo\.xcprivacy" "\$d\/PrivacyInfo\.xcprivacy"/)
})
