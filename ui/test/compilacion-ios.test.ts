import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * mobile/scripts/build-ios-push.sh --production is the TestFlight / App Store build (A215): `xcodebuild build` signs
 * with the development profile (aps-environment «development») and leaves an .app that cannot be uploaded, so it
 * archives and exports with the App Store profile.
 */
const script = readFileSync(new URL('../../mobile/scripts/build-ios-push.sh', import.meta.url), 'utf8')
const project = readFileSync(new URL('../../mobile/ios/App/App.xcodeproj/project.pbxproj', import.meta.url), 'utf8')

test('--production archives and exports for App Store Connect; the default stays a build to install', () => {
  const production = script.slice(script.indexOf('if [ "$ENV" = production ]; then\n  # An archive'))
  assert.match(production, /xcodebuild archive/)
  assert.match(production, /FARO_APS_ENVIRONMENT=production/)
  assert.match(production, /-exportArchive/)
  assert.match(production, /<key>method<\/key><string>app-store-connect<\/string>/)
  assert.match(production, /<key>teamID<\/key><string>\$TEAM<\/string>/)
  assert.match(production, /App\.ipa/)
  // The other branch is the build for her own device, with development entitlements.
  assert.match(production, /else\n\s+build App /)
})

test('the archive embeds the extension from where the script built it', () => {
  assert.match(script, /FARO_APPEX_DIR="\$MOBILE\/build\/Build\/Products\/Release-iphoneos"/)
  assert.match(project, /APPEX=\\"\$\{FARO_APPEX_DIR:-\$\{BUILT_PRODUCTS_DIR\}\}\/FaroNoticesService\.appex\\"/)
})
