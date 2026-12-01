// Runs as the `capacitor:update:after` hook (so after every `cap sync ios` / `cap update ios`).
//
// `cap sync` regenerates ios/App/CapApp-SPM/Package.swift with `platforms: [.iOS(.vNN)]`,
// taking only the MAJOR version of the Xcode project's IPHONEOS_DEPLOYMENT_TARGET. Faro
// needs iOS 18.1 (TailscaleKit's minimum, declared by the faro-tailscale package), and
// SwiftPM refuses a dependency whose minimum (18.1) is above its client's (18.0):
//   "The package product 'FaroTailscale-product' requires minimum platform version 18.1
//    for the iOS platform, but this target supports 18.0"
// so this rewrites the platform line with the project's full deployment target.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.env.CAPACITOR_PLATFORM_NAME && process.env.CAPACITOR_PLATFORM_NAME !== 'ios') process.exit(0)

const root = process.env.CAPACITOR_ROOT_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..')
const pbxproj = join(root, 'ios/App/App.xcodeproj/project.pbxproj')
const packageSwift = join(root, 'ios/App/CapApp-SPM/Package.swift')

const targets = [...readFileSync(pbxproj, 'utf8').matchAll(/IPHONEOS_DEPLOYMENT_TARGET = ([\d.]+);/g)].map((m) => m[1])
if (!targets.length) throw new Error(`no IPHONEOS_DEPLOYMENT_TARGET in ${pbxproj}`)
// Highest version used by any configuration.
const target = targets.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]

const text = readFileSync(packageSwift, 'utf8')
const platformLine = /platforms: \[\.iOS\((?:\.v\d+(?:_\d+)?|"[\d.]+")\)\]/
if (!platformLine.test(text)) throw new Error(`unexpected platforms line in ${packageSwift}`)
const next = text.replace(platformLine, `platforms: [.iOS("${target}")]`)
if (next !== text) {
  writeFileSync(packageSwift, next)
  console.log(`[faro] CapApp-SPM/Package.swift: platforms → .iOS("${target}")`)
}
