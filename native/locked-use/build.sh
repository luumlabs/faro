#!/bin/bash
# Build and sign only. This script never installs or changes authorizationdb.
set -euo pipefail
# The components go to /Library as they are built here: readable by everyone, whatever shell this runs from.
umask 022
cd "$(dirname "$0")"
python3 prepare.py
identity="${FARO_SIGNING_IDENTITY:-$(../../desktop/scripts/signing-identity.sh)}"
if [[ -z "$identity" ]]; then echo "A stable Apple signing identity is required; no ad-hoc installable build." >&2; exit 1; fi
swift build -c release
products="$(swift build -c release --show-bin-path)"
output="$PWD/bin"
mkdir -p "$output/Faro Guardian.app/Contents/MacOS" "$output/FaroLockAuth.bundle/Contents/MacOS" "$output/tests"
mkdir -p "$output/Faro Guardian.app/Contents/Resources"
cp ../../desktop/build/icon.png "$output/Faro Guardian.app/Contents/Resources/FaroShieldLogo.png"
mkdir -p "$output/Faro Validation.app/Contents/MacOS"
cp "$products/FaroLockValidation" "$output/Faro Validation.app/Contents/MacOS/"
cp "$products/FaroLockService" "$products/FaroLockInstaller" "$output/"
cp "$products/FaroGuardian" "$output/Faro Guardian.app/Contents/MacOS/"
# The debug map in a release build names the folders it was built in (the home folder's name included): not shipped.
# Before signing, since stripping changes the file.
strip -S "$output/FaroLockService" "$output/FaroLockInstaller" "$output/Faro Guardian.app/Contents/MacOS/FaroGuardian" "$output/Faro Validation.app/Contents/MacOS/FaroLockValidation"
python3 - "$output" <<'PY'
from pathlib import Path
import plistlib,sys
out=Path(sys.argv[1])
for name, executable, identifier in [('Faro Guardian.app','FaroGuardian','com.faro.locked-use.guardian'),('Faro Validation.app','FaroLockValidation','com.faro.locked-use.validationfixture'),('FaroLockAuth.bundle','FaroLockAuth','com.faro.locked-use.authorization')]:
 p={'CFBundleIdentifier':identifier,'CFBundleExecutable':executable,'CFBundleName':'Faro · Acceso protegido','CFBundlePackageType':'APPL' if name.endswith('.app') else 'BNDL','CFBundleVersion':'1','CFBundleShortVersionString':'1.1.4','LSUIElement':True,'NSInputMonitoringUsageDescription':'Faro detecta cuándo usas físicamente la Mac para detener su trabajo y devolver el bloqueo.'}
 (out/name/'Contents/Info.plist').write_bytes(plistlib.dumps(p))
PY
# A release build (FARO_SIGN_TIMESTAMP=1) carries Apple's secure timestamp, which notarization requires.
if [[ -n "${FARO_SIGN_TIMESTAMP:-}" ]]; then stamp=--timestamp; else stamp=--timestamp=none; fi
sign() { codesign --force --options runtime,library "$stamp" --sign "$identity" "$@"; }
sign --identifier com.faro.locked-use.broker "$output/FaroLockService"
sign --identifier com.faro.locked-use.installer "$output/FaroLockInstaller"
sign "$output/Faro Guardian.app"
sign "$output/Faro Validation.app"
team="$(codesign -dv "$output/FaroLockService" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
[[ "$team" =~ ^[A-Z0-9]{10}$ ]] || exit 1
authority="$(sed -n 's/^Authority=//p' <<< "$(codesign -dv --verbose=4 "$output/FaroLockService" 2>&1)" | sed -n 1p)"
case "$authority" in
  'Developer ID Application:'*) verifierFlags=(-D FARO_DEVELOPER_ID) ;;
  'Apple Development:'*) verifierFlags=(-D FARO_APPLE_DEVELOPMENT) ;;
  *) echo 'Protected access requires an Apple Development or Developer ID Application signature.' >&2; exit 1 ;;
esac
arch="$(uname -m)"
xcrun swiftc -parse-as-library -emit-object -target "$arch-apple-macos14.0" \
  -module-name FaroLockedUseTaskVerifier "${verifierFlags[@]}" Plugin/TaskVerifier.swift -o "$output/tests/task-verifier.o"
xcrun clang -target "$arch-apple-macos14.0" -fobjc-arc -std=gnu11 -Wall -Wextra -Werror -fvisibility=hidden \
  "-DFaro_SIGNING_TEAM=\"$team\"" -I Sources/FaroLockedUseNative/include -c Plugin/RemotePlugin.m -o "$output/tests/plugin.o"
xcrun clang -target "$arch-apple-macos14.0" -std=gnu11 -Wall -Wextra -Werror \
  -I Sources/FaroLockedUseNative/include -c Sources/FaroLockedUseNative/PeerIdentity.c -o "$output/tests/peer.o"
xcrun swiftc -emit-library -Xlinker -bundle -target "$arch-apple-macos14.0" -framework Security -framework Foundation -lbsm \
  "$output/tests/plugin.o" "$output/tests/peer.o" "$output/tests/task-verifier.o" -o "$output/FaroLockAuth.bundle/Contents/MacOS/FaroLockAuth"
sign "$output/FaroLockAuth.bundle"
xcrun clang -std=c11 -Wall -Wextra -Werror -mmacosx-version-min=14.0 -framework Security \
  Plugin/RemotePluginTests.c -o "$output/tests/plugin-abi-tests"
"$output/tests/plugin-abi-tests" "$output/FaroLockAuth.bundle/Contents/MacOS/FaroLockAuth"
for component in "$output/FaroLockService" "$output/FaroLockInstaller" "$output/Faro Guardian.app" "$output/FaroLockAuth.bundle"; do
  codesign --verify --strict "$component"
done
echo "Signed native candidate built. No macOS rights, services or lock state changed."
