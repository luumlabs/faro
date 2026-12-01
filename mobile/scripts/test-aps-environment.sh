#!/bin/bash
# Tests how the iPhone app tells which APNs environment its push token is for (ApsEnvironment in
# ios/App/App/FaroNotices.swift): the block between the aps-environment markers is compiled on its own with a small
# test main and run on this Mac. Usage: mobile/scripts/test-aps-environment.sh
set -euo pipefail
MOBILE="$(cd "$(dirname "$0")/.." && pwd)"
DIR="$(mktemp -d "${TMPDIR:-/tmp}/faro-aps.XXXXXX")"
trap 'rm -rf "$DIR"' EXIT
{
  echo 'import Foundation'
  sed -n '/MARK: aps-environment begin/,/MARK: aps-environment end/p' "$MOBILE/ios/App/App/FaroNotices.swift"
} > "$DIR/ApsEnvironment.swift"
cat > "$DIR/main.swift" <<'S'
import Foundation

var failed = 0
func check(_ name: String, _ got: String, _ want: String) {
    if got == want { print("ok   \(name)") } else { print("FAIL \(name): \(got) != \(want)"); failed += 1 }
}
/// A provisioning profile as the system embeds it: binary CMS bytes around the XML property list.
func profile(_ aps: String?) -> Data {
    let entitlements = aps.map { "<key>Entitlements</key><dict><key>aps-environment</key><string>\($0)</string></dict>" } ?? ""
    let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Name</key><string>x</string>\(entitlements)</dict></plist>"
    return Data([0x30, 0x82, 0x0a, 0xff, 0x06, 0x09]) + Data(xml.utf8) + Data([0x00, 0x9f, 0x31, 0x82])
}
let r = ApsEnvironment.resolve
check("App Store / TestFlight: no embedded profile, Info.plist says development", r(nil, false, "development"), "production")
check("App Store / TestFlight: no embedded profile, Info.plist says nothing", r(nil, false, nil), "production")
check("development profile", r(profile("development"), false, "production"), "development")
check("distribution profile (ad hoc, enterprise)", r(profile("production"), false, "development"), "production")
check("profile without the push entitlement: the build setting", r(profile(nil), false, "production"), "production")
check("profile that cannot be read: the build setting", r(Data([1, 2, 3]), false, "development"), "development")
check("simulator: the build setting", r(nil, true, "production"), "production")
check("simulator, nothing set", r(nil, true, nil), "development")
check("an unknown value is development", r(profile("staging"), false, nil), "development")
exit(failed == 0 ? 0 : 1)
S
swiftc -O -o "$DIR/test" "$DIR/ApsEnvironment.swift" "$DIR/main.swift"
"$DIR/test"
