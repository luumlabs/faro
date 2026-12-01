#!/bin/bash
# Package the server and signed native dependencies used by the matching macOS release.
set -euo pipefail
if [[ $# != 2 ]]; then echo "Usage: $0 /path/to/Faro.app /path/to/Faro-Server-macOS-arm64.tar.gz" >&2; exit 2; fi
app=$1
out=$2
resources="$app/Contents/Resources"
test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")" = com.faro.desktop
codesign --verify --deep --strict "$app"
test -x "$resources/bin/faro-server"
test -r "$resources/server/dist/faro-server.js"
mkdir -p "$(dirname "$out")"
# Stage on the destination filesystem so a failed build leaves the existing archive intact.
stage=$(mktemp -d "$(dirname "$out")/.faro-server.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
dist="$stage/FaroServer"
mkdir -p "$dist/bin"
cp -R "$resources/server" "$resources/node" "$resources/faro-guest" "$dist/"
cp "$resources/bin/faro-tsnet" "$resources/bin/faro-server" "$resources/bin/claude-login.command" "$dist/bin/"
cp "$resources"/{LICENSE.md,NOTICE.md,TRADEMARKS.md,THIRD_PARTY_LICENSES.md,THIRD_PARTY_NOTICES.md} "$dist/"
"$dist/bin/faro-server" --help >/dev/null
"$dist/node/bin/node" -e 'const {createRequire}=require("node:module"); const load=createRequire(process.argv[1]); const db=load("better-sqlite3")(":memory:"); db.prepare("SELECT 1").get(); db.close()' "$(cd "$dist" && pwd)/server/package.json"
COPYFILE_DISABLE=1 /usr/bin/tar --uid 0 --gid 0 --uname root --gname wheel \
  --no-xattrs --no-acls --no-fflags -czf "$stage/archive.tar.gz" -C "$stage" FaroServer
mv -f "$stage/archive.tar.gz" "$out"
