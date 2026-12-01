#!/usr/bin/env bash
# Build the GitHub edition. A distributable APK requires a maintainer-provided signing identity.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
case "${1:-debug}" in
  debug) task=assembleDebug ;;
  release)
    task=assembleRelease
    : "${FARO_ANDROID_KEYSTORE:?Set the release keystore path}"
    : "${FARO_ANDROID_KEY_ALIAS:?Set the release key alias}"
    : "${FARO_ANDROID_STORE_PASSWORD:?Set the keystore password}"
    : "${FARO_ANDROID_KEY_PASSWORD:?Set the key password}"
    ;;
  *) echo "Usage: build-android.sh [debug|release]" >&2; exit 2 ;;
esac
sdk_tools="${ANDROID_HOME:?Set ANDROID_HOME}/build-tools/36.0.0"
variant=${1:-debug}
(
  # Only apksigner needs the release credentials. UI builds, dependency hooks and Gradle inherit none.
  unset FARO_ANDROID_KEYSTORE FARO_ANDROID_KEY_ALIAS FARO_ANDROID_STORE_PASSWORD FARO_ANDROID_KEY_PASSWORD
  npm run build -w ui
  npm run sync:android -w mobile
  cd mobile/android
  ./gradlew ":app:$task"
)
dir="$root/mobile/android/app/build/outputs/apk/$variant"
apk="$dir/app-$variant.apk"
if [[ $variant == release ]]; then
  staging=$(mktemp -d "$dir/.faro-sign.XXXXXXXX")
  trap 'rm -rf "$staging"' EXIT
  key=$FARO_ANDROID_KEYSTORE
  [[ $key == /* ]] || key="$root/mobile/android/app/$key"
  "$sdk_tools/apksigner" sign --ks "$key" --ks-key-alias "$FARO_ANDROID_KEY_ALIAS" \
    --ks-pass env:FARO_ANDROID_STORE_PASSWORD --key-pass env:FARO_ANDROID_KEY_PASSWORD \
    --v4-signing-enabled false --out "$staging/app-release.apk" "$dir/app-release-unsigned.apk"
  apk="$staging/app-release.apk"
fi
unset FARO_ANDROID_KEYSTORE FARO_ANDROID_KEY_ALIAS FARO_ANDROID_STORE_PASSWORD FARO_ANDROID_KEY_PASSWORD
"$sdk_tools/zipalign" -c -P 16 4 "$apk"
"$sdk_tools/apksigner" verify --verbose --print-certs "$apk"
if [[ $variant == release ]]; then
  mv "$apk" "$dir/app-release.apk"
  apk="$dir/app-release.apk"
fi
node --input-type=module - "$apk" <<'JS'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
const apk = process.argv[2]
const hash = createHash('sha256')
for await (const chunk of createReadStream(apk)) hash.update(chunk)
console.log(hash.digest('hex'), apk)
JS
