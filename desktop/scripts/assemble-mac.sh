#!/bin/zsh
# Builds release/Faro.app from the Electron runtime: renames the app and its helpers, adds the icon, the app
# code, the UI, the bundled server (+ the packages it loads at run time) and the native binaries, then signs it
# (with the hardened runtime when there is a certificate; ad hoc otherwise).
# (electron-builder cannot run from a path containing UUID-like folders, so this does the same steps.)
#
# The version is desktop/package.json "version" (CFBundleShortVersionString). The build number (CFBundleVersion) is the
# UTC minute the build starts, YYMMDDHHMM (scripts/build-number.sh): every binary has a number of its own and a later one
# a higher one, which is what the updater compares. FARO_VERSION and FARO_BUILD override them. FARO_OUT_DIR builds somewhere
# other than release/ (release-mac.sh uses it, so publishing never touches the Faro.app that is running from release/).
set -euo pipefail
# What ships is readable by everyone and writable only by its owner, whatever shell this runs from: build 12 came from
# one with umask 077, shipped every file 0600/0700, and the protected-access installer copied those modes to /Library.
umask 022
cd "$(dirname "$0")/.."
ROOT="$(cd .. && pwd)"
OUT="${FARO_OUT_DIR:-release}"
case "$OUT" in
  ''|/|.|..|*/..|../*|*/../*) echo "FARO_OUT_DIR no válido: $OUT" >&2; exit 2 ;;
esac
VARIANT="${FARO_VARIANT:-}"
if [[ -n "$VARIANT" ]]; then
  APP_NAME="Faro $VARIANT"
  BUNDLE_ID="com.faro.desktop.${VARIANT:l}"
else
  APP_NAME="Faro"
  BUNDLE_ID="com.faro.desktop"
fi
APP="$OUT/$APP_NAME.app"
PLIST=/usr/libexec/PlistBuddy
IDENTITY="${FARO_SIGNING_IDENTITY:-$(scripts/signing-identity.sh)}"
[[ "$IDENTITY" != '-' ]] || IDENTITY=''
# The plug-in embeds this team's requirement. Use the same identity for every
# native build and the final app; a later identity selection must not drift.
export FARO_SIGNING_IDENTITY="$IDENTITY"
VERSION="${FARO_VERSION:-$(node -p "require('./package.json').version")}"
BUILD="${FARO_BUILD:-$(bash "$ROOT/scripts/build-number.sh")}"
version_pattern='^[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.-]+)?$'
[[ "$VERSION" =~ $version_pattern ]] || { echo "versión no válida en package.json: $VERSION" >&2; exit 2; }
[[ "$BUILD" =~ ^[0-9]+$ ]] || { echo "número de build no válido: $BUILD" >&2; exit 2; }

npm run build >/dev/null
(cd "$ROOT" && npm run build -w ui >/dev/null && npm run build -w server >/dev/null && node server/scripts/vendor.mjs >/dev/null)

# Electron's own binary: npm ci leaves it for the first `electron` run, so a fresh clone may not have it yet. Its
# installer does nothing when the right version is there, and checks a download against the checksums the electron
# package carries (none of the variables that would change where it looks or what it checks against are passed on).
# A version to publish unpacks it again, so what ships is that checked download and never a folder changed since.
[[ "${FARO_REBUILD_NATIVE:-0}" != 1 ]] || \
  rm -rf "$ROOT/node_modules/electron/dist" "$ROOT/node_modules/electron/path.txt"
(cd "$ROOT" && env -u ELECTRON_OVERRIDE_DIST_PATH -u ELECTRON_INSTALL_PLATFORM -u ELECTRON_INSTALL_ARCH \
  -u npm_config_platform -u npm_config_arch -u electron_use_remote_checksums -u npm_config_electron_use_remote_checksums \
  node node_modules/electron/install.js)
[[ -x "$ROOT/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]] || { echo "Electron no está en node_modules/electron/dist: vuelve a ejecutar npm ci" >&2; exit 1; }

rm -rf "$OUT" && mkdir -p "$OUT"
cp -R "$ROOT/node_modules/electron/dist/Electron.app" "$APP"
# Electron's license and the notices of Chromium and its components sit next to Electron.app, not inside it.
cp "$ROOT/node_modules/electron/dist/LICENSE" "$APP/Contents/Resources/LICENSE-electron"
cp "$ROOT/node_modules/electron/dist/LICENSES.chromium.html" "$APP/Contents/Resources/LICENSES.chromium.html"

# Main executable and bundle identity.
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/Faro"
INFO="$APP/Contents/Info.plist"
$PLIST -c "Set :CFBundleExecutable Faro" "$INFO"
$PLIST -c "Set :CFBundleName $APP_NAME" "$INFO"
$PLIST -c "Set :CFBundleDisplayName $APP_NAME" "$INFO" 2>/dev/null || $PLIST -c "Add :CFBundleDisplayName string $APP_NAME" "$INFO"
$PLIST -c "Set :CFBundleIdentifier $BUNDLE_ID" "$INFO"
$PLIST -c "Set :CFBundleShortVersionString $VERSION" "$INFO"
$PLIST -c "Set :CFBundleVersion $BUILD" "$INFO"
$PLIST -c "Set :CFBundleIconFile icon.icns" "$INFO"
$PLIST -c "Add :NSAppleEventsUsageDescription string 'Faro usa Automatización para que tus agentes trabajen con Calendario, Recordatorios y Mensajes cuando se lo pides.'" "$INFO" 2>/dev/null || true
$PLIST -c "Add :NSCalendarsFullAccessUsageDescription string 'Faro importa citas de Apple a su calendario interno. Sólo cambia el calendario de Apple cuando lo pides y apruebas expresamente.'" "$INFO" 2>/dev/null || true
$PLIST -c "Set :LSApplicationCategoryType public.app-category.productivity" "$INFO" 2>/dev/null || $PLIST -c "Add :LSApplicationCategoryType string public.app-category.productivity" "$INFO"
# The helpers inside (macctl, faro-auth, faro-voice, the locked-use pieces) are built for macOS 14: the app says so
# instead of opening on 13 and failing later.
$PLIST -c "Set :LSMinimumSystemVersion 14.0" "$INFO" 2>/dev/null || $PLIST -c "Add :LSMinimumSystemVersion string 14.0" "$INFO"
# Electron's own generic prompts for things Faro never uses.
for unused in NSBluetoothAlwaysUsageDescription NSBluetoothPeripheralUsageDescription; do $PLIST -c "Delete :$unused" "$INFO" 2>/dev/null || true; done
# Her folders: an agent that reads or saves a file there makes macOS ask, in Faro's words.
for folder in Desktop Documents Downloads; do
  $PLIST -c "Delete :NS${folder}FolderUsageDescription" "$INFO" 2>/dev/null || true
  $PLIST -c "Add :NS${folder}FolderUsageDescription string 'Faro abre o guarda aquí un archivo solo cuando se lo pides.'" "$INFO"
done
$PLIST -c "Delete :NSMicrophoneUsageDescription" "$INFO" 2>/dev/null || true
$PLIST -c "Add :NSMicrophoneUsageDescription string 'Faro usa el micrófono para dictar. Toca de nuevo o suelta el botón para terminar y revisar el texto.'" "$INFO"
$PLIST -c "Add :NSSpeechRecognitionUsageDescription string 'Faro convierte tus notas de voz en texto aquí mismo, en tu Mac.'" "$INFO" 2>/dev/null || true
$PLIST -c "Delete :NSCameraUsageDescription" "$INFO" 2>/dev/null || true

# The permission texts in each language Faro speaks (macOS shows them in the Mac's language; Info.plist keeps Spanish).
write_strings() { # $1 lproj, then key=value pairs
  local dir="$APP/Contents/Resources/$1.lproj"; shift
  mkdir -p "$dir"
  : > "$dir/InfoPlist.strings"
  for pair in "$@"; do printf '"%s" = "%s";\n' "${pair%%=*}" "${pair#*=}" >> "$dir/InfoPlist.strings"; done
}
ES=(
  "NSCalendarsFullAccessUsageDescription=Faro importa citas de Apple a su calendario interno. Sólo cambia el calendario de Apple cuando lo pides y apruebas expresamente."
  "NSAppleEventsUsageDescription=Faro usa Automatización para que tus agentes trabajen con Calendario, Recordatorios y Mensajes cuando se lo pides."
  "NSMicrophoneUsageDescription=Faro usa el micrófono para dictar. Toca de nuevo o suelta el botón para terminar y revisar el texto."
  "NSSpeechRecognitionUsageDescription=Faro convierte tus notas de voz en texto aquí mismo, en tu Mac."
  "NSDesktopFolderUsageDescription=Faro abre o guarda aquí un archivo solo cuando se lo pides."
  "NSDocumentsFolderUsageDescription=Faro abre o guarda aquí un archivo solo cuando se lo pides."
  "NSDownloadsFolderUsageDescription=Faro abre o guarda aquí un archivo solo cuando se lo pides."
)
EN=(
  "NSCalendarsFullAccessUsageDescription=Faro imports Apple appointments into its own calendar. It changes Apple Calendar only when you explicitly request and approve it."
  "NSAppleEventsUsageDescription=Faro uses Automation so your agents can work with Calendar, Reminders and Messages when you ask them to."
  "NSMicrophoneUsageDescription=Faro uses the microphone for dictation. Tap again or release the button to finish and review your text."
  "NSSpeechRecognitionUsageDescription=Faro turns your voice notes into text right here, on your Mac."
  "NSDesktopFolderUsageDescription=Faro opens or saves a file here only when you ask it to."
  "NSDocumentsFolderUsageDescription=Faro opens or saves a file here only when you ask it to."
  "NSDownloadsFolderUsageDescription=Faro opens or saves a file here only when you ask it to."
)
write_strings es "${ES[@]}"
[ -d "$APP/Contents/Resources/es_419.lproj" ] && write_strings es_419 "${ES[@]}"
write_strings en "${EN[@]}"

# Helpers must be named after the app (CFBundleName).
for helper in "$APP"/Contents/Frameworks/Electron\ Helper*.app; do
  name="$(basename "$helper" .app)"
  newname="${name/Electron/$APP_NAME}"
  mv "$helper/Contents/MacOS/$name" "$helper/Contents/MacOS/$newname"
  $PLIST -c "Set :CFBundleExecutable $newname" "$helper/Contents/Info.plist" 2>/dev/null || $PLIST -c "Add :CFBundleExecutable string $newname" "$helper/Contents/Info.plist"
  $PLIST -c "Set :CFBundleName $newname" "$helper/Contents/Info.plist"
  suffix="$(echo "${name#Electron Helper}" | tr -d ' ()' | tr 'A-Z' 'a-z')"
  $PLIST -c "Set :CFBundleIdentifier ${BUNDLE_ID}.helper${suffix:+.$suffix}" "$helper/Contents/Info.plist"
  mv "$helper" "$(dirname "$helper")/$newname.app"
done

# Icon.
ICONSET="$OUT/icon.iconset"
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s build/icon.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) build/icon.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/icon.icns"
rm -rf "$ICONSET" "$APP/Contents/Resources/electron.icns" "$APP/Contents/Resources/default_app.asar"
# macOS 26+ uses the layered icon (light, dark and tinted) from build/AppIcon.icon; older macOS keeps icon.icns.
# Both build/icon.png and build/AppIcon.icon come from scripts/icon/build-icons.mjs.
# actool comes with Xcode. A copy built for trying Faro on a Mac that has only the command line tools keeps
# icon.icns alone (and says so); a version to publish is never built without it.
if xcrun --find actool >/dev/null 2>&1; then
  ACTOOL_OUT="$(cd "$OUT" && pwd)/actool"
  mkdir -p "$ACTOOL_OUT"
  xcrun actool --compile "$ACTOOL_OUT" --platform macosx --minimum-deployment-target 26.0 --app-icon AppIcon \
    --output-partial-info-plist "$ACTOOL_OUT/partial.plist" "$ROOT/desktop/build/AppIcon.icon" >/dev/null
  cp "$ACTOOL_OUT/Assets.car" "$APP/Contents/Resources/Assets.car"
  $PLIST -c "Add :CFBundleIconName string AppIcon" "$INFO" 2>/dev/null || $PLIST -c "Set :CFBundleIconName AppIcon" "$INFO"
  rm -rf "$ACTOOL_OUT"
elif [[ -n "${FARO_SIGN_TIMESTAMP:-}" ]]; then
  echo "Falta Xcode (actool): una versión para publicar lleva el icono en capas." >&2
  exit 1
else
  echo "aviso: sin Xcode (actool); esta copia lleva solo icon.icns, sin el icono en capas de macOS 26+" >&2
fi

# App code, UI, server and native binaries. The app's own code is staged beside the bundle: it goes into
# Resources/app.asar once everything else is signed (below).
RES="$APP/Contents/Resources"
STAGE="$OUT/app"
mkdir -p "$STAGE/dist" "$RES/server/dist" "$RES/bin"
cp dist/main.cjs dist/preload.cjs dist/remote-pointer-preload.cjs dist/browser-storage-preload.cjs "$STAGE/dist/"
cp dist/pass-preload.cjs dist/pass-frame-preload.cjs dist/chrome-extension-api.preload.js dist/chrome-extension-api.frame-preload.js dist/electron-chrome-extensions-LICENSE "$STAGE/dist/"
cp -R vendor/proton-pass "$RES/proton-pass"
# The app's identity and its update settings (desktop/src/updater.ts reads them from there): every repo and key.
node scripts/app-package.mjs "$STAGE/package.json" "$VERSION" "$BUILD" "$VARIANT"
cp -R "$ROOT/ui/dist" "$RES/ui"
cp "$ROOT/server/dist/main.js" "$ROOT/server/dist/faro-server.js" "$RES/server/dist/"
install -m 0755 "$ROOT/server/deploy/macos/faro-server" "$RES/bin/faro-server"
install -m 0755 "$ROOT/server/deploy/claude-login.command" "$RES/bin/claude-login.command"
mkdir -p "$RES/faro-guest"
install -m 0644 "$ROOT/server/deploy/desktop/"{desktop_session,macos_guest}.py "$RES/faro-guest/"
# Standalone CLI for multi-scale web & Reddit research (server/src/cli/faro-research.ts).
cp "$ROOT/server/dist/faro-research.js" "$RES/server/dist/"
# The worker thread that reads attached documents off the server's own thread (server/src/services/attachment-text.ts).
cp "$ROOT/server/dist/attachment-reader.js" "$RES/server/dist/"
# The worker thread that reads a card's article off the server's thread (server/src/services/article-reader.ts).
cp "$ROOT/server/dist/article-reader.js" "$RES/server/dist/"
# The worker thread that takes incognito chats out of a copy of faro.db and compacts it (server/src/services/backups.ts).
cp "$ROOT/server/dist/backup-scrub.js" "$RES/server/dist/"
# Cold code-site history checks run off the server thread too.
cp "$ROOT/server/dist/opened-host.js" "$RES/server/dist/"
# The process that transcribes one dictation with SenseVoice and ends (server/src/services/local-stt.ts).
cp "$ROOT/server/dist/sensevoice-worker.cjs" "$RES/server/dist/"
# The process that embeds texts for search by meaning on this Mac, kept a few minutes (server/src/services/local-embeddings.ts).
cp "$ROOT/server/dist/embed-worker.mjs" "$RES/server/dist/"
# Loaded first by a gallery connector's own process, to set its keys inside it instead of in its environment (services/connector-keys.ts).
cp -R "$ROOT/server/dist/connector-preload" "$RES/server/dist/connector-preload"
cp "$ROOT/server/package.json" "$RES/server/"
# Loaded first by the server's Node (desktop/src/server.ts): modules only from inside the app.
cp build/server-guard.cjs "$RES/server/guard.cjs"
cp -R "$ROOT/server/plugins" "$RES/server/plugins"
cp -R "$ROOT/server/build/vendor/node_modules" "$RES/server/node_modules"
# The local dictation runtime ships inside the app (sherpa-onnx with ONNX Runtime): their licences, and the notices of
# what each compiles in, travel with it.
cp "$ROOT/server/licenses/LICENSE-sherpa-onnx" "$ROOT/server/licenses/ThirdPartyNotices-sherpa-onnx.txt" \
  "$ROOT/server/licenses/LICENSE-onnxruntime" "$ROOT/server/licenses/ThirdPartyNotices-onnxruntime.txt" "$RES/server/"
# So does the runtime of search by meaning on the Mac (node-llama-cpp's prebuilt llama.cpp with Metal): llama.cpp's
# license, and the notices of what its binaries compile in.
cp "$ROOT/server/licenses/LICENSE-llama.cpp" "$ROOT/server/licenses/ThirdPartyNotices-llama.cpp.txt" "$RES/server/"
# A version to publish (FARO_REBUILD_NATIVE=1, which release-mac.sh sets) builds every native part again from this
# checkout, so none of them comes from an older tree than the one the release is tagged at.
REBUILD="${FARO_REBUILD_NATIVE:-0}"
# Owner authentication (Touch ID or the login password) for sensitive actions: small, built here when missing or stale.
if [[ "$REBUILD" == 1 || ! -x "$ROOT/native/auth/bin/faro-auth" || "$ROOT/native/auth/main.swift" -nt "$ROOT/native/auth/bin/faro-auth" || "$ROOT/native/auth/Info.plist" -nt "$ROOT/native/auth/bin/faro-auth" ]]; then
  "$ROOT/native/auth/build.sh" >/dev/null
fi
# The text of a PDF attached in the chat (PDFKit; the server runs it boxed): small, built here when missing or stale.
if [[ "$REBUILD" == 1 || ! -x "$ROOT/native/pdftext/bin/faro-pdftext" || "$ROOT/native/pdftext/main.swift" -nt "$ROOT/native/pdftext/bin/faro-pdftext" ]]; then
  "$ROOT/native/pdftext/build.sh" >/dev/null
fi
# The Mac helper, the tailnet and the voice: rebuilt when a source is newer than the binary (or it is missing), so a
# copy never ships a helper older than its code. Their builds are incremental.
stale() { local bin="$1"; shift; [[ "$REBUILD" == 1 || ! -x "$bin" ]] || [[ -n "$(find "$@" -newer "$bin" -type f 2>/dev/null | head -1)" ]]; }
# macctl links locked-use's FaroLockedUseKit: what prepare.py makes it from counts, never the Sources it writes again
# on every build (always newer than the binary once locked-use/build.sh runs). Info.plist is embedded at link time.
LU="$ROOT/native/locked-use"
if stale "$ROOT/native/macctl/bin/macctl" "$ROOT/native/macctl/Sources" "$ROOT/native/macctl/Package.swift" "$ROOT/native/macctl/Info.plist" "$ROOT/native/macctl/build.sh" \
  "$LU/Package.swift" "$LU/prepare.py" "$LU/upstream.json" "$LU/Integration" "$LU/patches" "$LU/vendor"; then
  "$ROOT/native/macctl/build.sh" >/dev/null
fi
# faro-tsnet also follows its build script and the Go it was built with (a Go update fixes its standard library:
# toolchain-changed.sh compares versions, not dates).
if stale "$ROOT/native/tsnet/bin/faro-tsnet" "$ROOT"/native/tsnet/*.go "$ROOT/native/tsnet/go.mod" "$ROOT/native/tsnet/go.sum" "$ROOT/native/tsnet/build.sh" "$ROOT/native/tsnet/buildtools/wireguard-init.go" \
  || "$ROOT/native/tsnet/toolchain-changed.sh" "$ROOT"; then
  "$ROOT/native/tsnet/build.sh" >/dev/null
fi
if stale "$ROOT/native/voice/bin/faro-voice" "$ROOT/native/voice/main.swift" "$ROOT/native/voice/Info.plist"; then
  "$ROOT/native/voice/build.sh" >/dev/null
fi
cp "$ROOT/native/tsnet/bin/faro-tsnet" "$ROOT/native/macctl/bin/macctl" "$ROOT/native/voice/bin/faro-voice" "$ROOT/native/auth/bin/faro-auth" "$ROOT/native/pdftext/bin/faro-pdftext" "$RES/bin/"
# macctl carries open-computer-use's code (MIT) through FaroLockedUseKit, with a certificate or without: its license
# goes beside it.
cp "$ROOT/native/locked-use/vendor/ocu/LICENSE" "$RES/bin/LICENSE-OpenComputerUse"
# A release carries the verified driver and its notices next to macctl. An ordinary development
# build can use macctl's own input engine if the optional driver could not be prepared.
if "$ROOT/native/cua/prepare.sh" && [[ -x "$ROOT/native/cua/bin/cua-driver" ]]; then
  cp "$ROOT/native/cua/bin/cua-driver" "$ROOT/native/cua/LICENSE-cua-driver.md" "$ROOT/native/cua/THIRD_PARTY-cua-driver.txt" "$RES/bin/"
  if [[ -n "${FARO_CUA_SOURCE:-}" ]]; then
    cp "$ROOT/native/cua/CUA-CRYPTO-NOTICE" "$RES/bin/"
  fi
elif [[ -n "${FARO_SIGN_TIMESTAMP:-}" || -n "${FARO_CUA_SOURCE:-}" ]]; then
  echo "Falta Cua Driver (native/cua/bin/cua-driver): una versión para publicar lo lleva. native/cua/prepare.sh dice arriba por qué no se preparó." >&2
  exit 1
fi
# Whether macOS lets Faro notify, asked from Faro's own process (a Node-API add-on; never a prompt). Signed below
# with the other add-ons in Resources (library validation: Faro's Team ID).
if [[ "$REBUILD" == 1 || ! -f "$ROOT/native/notices/bin/faro_notices.node" || "$ROOT/native/notices/notices.mm" -nt "$ROOT/native/notices/bin/faro_notices.node" ]]; then
  "$ROOT/native/notices/build.sh" >/dev/null
fi
mkdir -p "$RES/native"
cp "$ROOT/native/notices/bin/faro_notices.node" "$RES/native/faro_notices.node"
if [[ -n "$IDENTITY" ]]; then
  zsh "$ROOT/native/protected-peer/build.sh" >/dev/null
  cp "$ROOT/native/protected-peer/bin/faro_protected_peer.node" "$RES/native/faro_protected_peer.node"
  # Bundling is separate from administrator installation and native validation.
  bash "$ROOT/native/locked-use/build.sh" >/dev/null
  mkdir -p "$RES/LockedUse"
  for component in FaroLockService FaroLockInstaller 'Faro Guardian.app' 'Faro Validation.app' FaroLockAuth.bundle; do
    cp -R "$ROOT/native/locked-use/bin/$component" "$RES/LockedUse/"
    codesign --verify --strict "$RES/LockedUse/$component"
  done
  cp "$ROOT/native/locked-use/vendor/ocu/LICENSE" "$RES/LockedUse/LICENSE-OpenComputerUse"
fi
mkdir -p "$RES/server/mcp/proton"
cp -R "$ROOT/server/mcp/proton/dist" "$RES/server/mcp/proton/"

# Faro's license, its additional terms, its marks and the third-party notices, and the full license text of every
# third-party package inside the app's code, the server, the Proton connector, the packages copied whole and the
# private tunnel (its Go modules and the Go runtime), taken from what this build holds (scripts/licenses.mjs). The
# interface's own are in ui/THIRD_PARTY_LICENSES.md, which its build writes. A version to publish fails if a package
# has no text.
cp "$ROOT/LICENSE.md" "$ROOT/NOTICE.md" "$ROOT/TRADEMARKS.md" "$ROOT/THIRD_PARTY_NOTICES.md" "$RES/"
LICENSES=(--out "$RES/THIRD_PARTY_LICENSES.md" --texts "$ROOT/server/licenses/packages.json"
  --dir "The Swift Programming Language|6.4|Apache-2.0 with Swift Runtime Library Exception|$ROOT/server/licenses/swift-book"
  --meta "$ROOT/server:build/meta-server.json" --meta "$ROOT/server:build/meta-proton.json"
  --copied "$RES/server/node_modules" --go "$RES/bin/faro-tsnet")
for meta in main preload remote-pointer-preload browser-storage-preload pass-preload; do LICENSES+=(--meta "$ROOT/desktop:dist/meta-$meta.json"); done
[[ -z "${FARO_SIGN_TIMESTAMP:-}" ]] || LICENSES+=(--strict)
PATH="$ROOT/.toolchain/go/bin:$PATH" GOMODCACHE="$ROOT/.toolchain/gopath/pkg/mod" GOTOOLCHAIN=local \
  node "$ROOT/scripts/licenses.mjs" "${LICENSES[@]}" >/dev/null

# Node for the server and for connectors (npx), so the Mac needs nothing installed. Same version the server is
# developed and tested with.
NODE_HOME="$(cd "$(dirname "$(node -p process.execPath)")/.." && pwd)"
# It must be the line Faro is built with (.nvmrc), for Apple silicon and linking only macOS's own libraries: a Homebrew
# Node, or another major, would run here and fail at launch on every other Mac.
mkdir -p "$RES/node/bin" "$RES/node/lib/node_modules"
if [[ -n "${FARO_MAC_NODE_RUNTIME:-}" ]]; then
  NODE_BINARY="$FARO_MAC_NODE_RUNTIME/node"
  NODE_LICENSE="$FARO_MAC_NODE_RUNTIME/Node-LICENSE"
  "$NODE_BINARY" "$ROOT/server/deploy/node-runtime/verify.mjs" arm64 "$FARO_MAC_NODE_RUNTIME" darwin
  cp "$FARO_MAC_NODE_RUNTIME/OPENSSL-NOTICE" "$RES/node/OPENSSL-NOTICE"
  ln -s LICENSE "$RES/node/Node-LICENSE"
else
  NODE_BINARY="$NODE_HOME/bin/node"
  NODE_LICENSE="$NODE_HOME/LICENSE"
  [[ -f "$NODE_LICENSE" ]] || NODE_LICENSE="$NODE_HOME/share/doc/node/LICENSE"
fi
bash "$ROOT/desktop/scripts/check-node-runtime.sh" "$NODE_BINARY" "$ROOT/.nvmrc" "$RES/node/bin/node" || exit 1
NPM_HOME="$NODE_HOME/lib/node_modules/npm"
# Homebrew keeps npm in libexec/lib/node_modules: the npm on PATH says where.
[[ -f "$NPM_HOME/package.json" ]] || NPM_HOME="$(cd "$(dirname "$(node -p "require('fs').realpathSync(process.argv[1])" "$(command -v npm)")")/.." && pwd)"
[[ "$(node -p "require(process.argv[1]).name" "$NPM_HOME/package.json" 2>/dev/null)" == npm ]] || { echo "npm not found next to this Node ($NODE_HOME): install Node 26 from nodejs.org, or with nvm or fnm" >&2; exit 2; }
[[ -f "$NODE_LICENSE" ]] || { echo "Node's LICENSE not found in $NODE_HOME: install Node 26 from nodejs.org, or with nvm or fnm" >&2; exit 2; }
cp -R "$NPM_HOME" "$RES/node/lib/node_modules/npm"
rm -rf "$RES/node/lib/node_modules/npm/docs" "$RES/node/lib/node_modules/npm/man"
python3 "$ROOT/desktop/scripts/stage-npm.py" "$RES/node/lib/node_modules/npm/node_modules" "$RES/server/node_modules"
if [[ "$(uname -m)" == "arm64" && -d "$RES/server/node_modules" ]]; then
  find "$RES/server/node_modules" -type f -name '*darwin-x64*.node' -delete
fi
cp "$NODE_LICENSE" "$RES/node/LICENSE"
node "$ROOT/server/scripts/clean-package-metadata.mjs" "$RES/node/lib/node_modules" "$RES/server/node_modules"
ln -s ../lib/node_modules/npm/bin/npm-cli.js "$RES/node/bin/npm"
ln -s ../lib/node_modules/npm/bin/npx-cli.js "$RES/node/bin/npx"

# Electron fuses: the app binary cannot be reused as a plain Node runtime or debugged through flags or
# NODE_OPTIONS, and cookies on disk are encrypted with Faro's Keychain key (the agents' sign-ins, like Chrome's;
# main.ts rewrites the ones already saved, once). The app's code loads only from Resources/app.asar, whose header must
# hash to the value in Info.plist (written below) and each file in it to the header. Read back so a fuse that did not
# flip fails the build.
node -e "
const { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options, FuseState } = require('@electron/fuses')
const want = {
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
}
;(async () => {
  await flipFuses(process.argv[1], { version: FuseVersion.V1, ...want })
  const wire = await getCurrentFuseWire(process.argv[1])
  for (const [k, on] of Object.entries(want)) if (wire[k] !== (on ? FuseState.ENABLE : FuseState.DISABLE)) throw new Error('fuse ' + FuseV1Options[k] + ' did not flip')
})().catch((e) => { console.error(e); process.exit(1) })
" "$APP/Contents/MacOS/Faro"

# Signing. With a real certificate (scripts/signing-identity.sh: Developer ID, else Apple Development) macOS
# remembers Faro's privacy grants (Accessibility and Screen Recording for computer use, Automation, Microphone)
# by its designated requirement (bundle id + team + certificate), so they survive every rebuild and update; the
# hardened runtime and the entitlements below do not change it. Ad hoc otherwise: each build is then a "new app" to
# macOS and the grants have to be given again.
#
# Every executable is signed with the hardened runtime (no injected libraries, no debugger attach, no DYLD_*
# variables) and only the entitlements it needs (build/entitlements/*.plist, which say why), inside out: the code
# nested in the frameworks, the frameworks, the helper apps, the native add-ons and tools in Resources, the bundled
# Node, then (once app.asar is built) the app. No --deep: each piece gets its own entitlements. The hardened runtime
# needs the certificate (library validation compares Team IDs: an ad hoc app could not even load its own frameworks),
# so an ad hoc build is signed as before, unhardened, and says so.
ENT="build/entitlements"
# (What a tool says is read whole before grep -q searches it: with pipefail a pipe into grep -q fails when grep stops
# at the first match while the tool is still writing.)
ismacho() { grep -q '^Mach-O' <<< "$(file -b "$1" 2>/dev/null)"; }
# sign <path> [entitlements] [identifier]
# A release (FARO_SIGN_TIMESTAMP=1, set by release-mac.sh) carries Apple's secure timestamp on every signature:
# notarization refuses a build without it. A development build signs offline, with none.
if [[ -n "${FARO_SIGN_TIMESTAMP:-}" && -n "$IDENTITY" ]]; then TIMESTAMP=(--timestamp); else TIMESTAMP=(--timestamp=none); fi
sign() {
  local args=(--force "${TIMESTAMP[@]}" --sign "${IDENTITY:--}")
  if [[ -n "$IDENTITY" ]]; then
    args+=(--options runtime)
    if [[ -n "${2:-}" ]]; then args+=(--entitlements "$2"); fi
  fi
  if [[ -n "${3:-}" ]]; then args+=(--identifier "$3"); fi
  codesign "${args[@]}" "$1" >/dev/null 2>&1 || { echo "codesign failed: ${1#$APP/}" >&2; return 1; }
}
sign_inside() {
  local fw f helper
  for fw in "$APP"/Contents/Frameworks/*.framework; do
    while IFS= read -r -d '' f; do
      if [[ "$f" != "$fw/Versions/A/$(basename "$fw" .framework)" ]] && ismacho "$f"; then sign "$f" || return 1; fi
    done < <(find "$fw/Versions/A" -type f -print0)
    sign "$fw" || return 1
  done
  for helper in "$APP"/Contents/Frameworks/*.app; do
    case "$(basename "$helper")" in
      *"(Plugin).app") sign "$helper" || return 1 ;;
      *) sign "$helper" "$ENT/helper.plist" || return 1 ;;
    esac
  done
  # Native add-ons and anything else compiled inside Resources (dictation's sherpa-onnx and ONNX Runtime, llama.cpp's
  # backends, which it loads as .so bundles…).
  while IFS= read -r -d '' f; do
    case "$f" in "$RES/bin/"*|"$RES/node/bin/node"|"$RES/LockedUse/"*) continue ;; esac
    if ismacho "$f"; then sign "$f" || return 1; fi
  done < <(find "$RES" -type f \( -name '*.node' -o -name '*.dylib' -o -name '*.so' -o -perm -u+x \) -print0)
  # macctl reads her calendar (EventKit): under the hardened runtime macOS refuses it, without asking, to a binary
  # that does not carry the entitlement.
  sign "$RES/bin/macctl" "$ENT/macctl.plist" com.faro.macctl || return 1
  for pair in faro-tsnet:com.faro.tsnet faro-voice:com.faro.voice faro-auth:com.faro.auth faro-pdftext:com.faro.pdftext; do
    sign "$RES/bin/${pair%%:*}" "" "${pair#*:}" || return 1
  done
  # No entitlements: it runs inside Faro's own permissions, and without the Apple Events one the hardened runtime
  # keeps it from scripting other apps, which Faro never asks of it.
  if [[ -x "$RES/bin/cua-driver" ]]; then sign "$RES/bin/cua-driver" "" com.faro.cua-driver || return 1; fi
  sign "$RES/node/bin/node" "$ENT/node.plist" com.faro.node || return 1
}
# Copies made before this line (or a stray umask) can carry owner-only modes; modes are not part of a signature.
chmod -R u+rwX,go+rX,go-w "$APP"
sign_inside

# The app's code in one archive, Resources/app.asar, carrying the SHA-256 of every file Faro runs from the rest of
# Resources (src/integrity.ts: main.ts compares them before the server or a window). Built now, after the code in
# Resources is signed (signing rewrites it), and recorded in Info.plist before the app's own signature seals both.
ASAR_HASH="$(node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module -e "
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createPackage, getRawHeader } from '@electron/asar'
import { buildManifest, MANIFEST_NAME } from './src/integrity.ts'
const [stage, res] = process.argv.slice(1)
const m = buildManifest(res)
for (const must of ['server/dist/main.js', 'ui/index.html', 'bin/macctl', 'node/bin/node']) if (!m.files[must]) throw new Error('integrity.json sin ' + must)
writeFileSync(join(stage, 'dist', MANIFEST_NAME), JSON.stringify(m))
await createPackage(stage, join(res, 'app.asar'))
// What Electron compares with Info.plist: the SHA-256 of the archive's header as stored.
process.stdout.write(createHash('sha256').update(getRawHeader(join(res, 'app.asar')).headerString).digest('hex'))
" "$STAGE" "$RES")"
[[ "$ASAR_HASH" =~ ^[0-9a-f]{64}$ ]] || { echo "app.asar: no hash" >&2; exit 1; }
rm -rf "$STAGE"
$PLIST -c "Delete :ElectronAsarIntegrity" "$INFO" 2>/dev/null || true
$PLIST -c "Add :ElectronAsarIntegrity dict" "$INFO"
$PLIST -c "Add :ElectronAsarIntegrity:Resources/app.asar dict" "$INFO"
$PLIST -c "Add :ElectronAsarIntegrity:Resources/app.asar:algorithm string SHA256" "$INFO"
$PLIST -c "Add :ElectronAsarIntegrity:Resources/app.asar:hash string $ASAR_HASH" "$INFO"

# LockedUse components are already signed by the pinned build identity.
# Keep their code hashes when sealing the outer app.
sign "$APP" "$ENT/app.plist"
codesign --verify --deep --strict "$APP"
# With the certificate: every piece of code in the app carries Faro's Team ID, and every executable the hardened runtime.
if [[ -n "$IDENTITY" ]]; then
  TEAM="$(codesign -dv "$APP" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  bad=0
  while IFS= read -r -d '' f; do
    ismacho "$f" || continue
    info="$(codesign -dv "$f" 2>&1)"
    if [[ "$(printf '%s\n' "$info" | sed -n 's/^TeamIdentifier=//p')" != "$TEAM" ]]; then echo "✗ not signed by $TEAM: ${f#$APP/}" >&2; bad=1; fi
    if grep -q 'executable' <<< "$(file -b "$f")" && ! grep -q 'flags=0x[0-9a-f]*([^)]*runtime' <<< "$info"; then echo "✗ no hardened runtime: ${f#$APP/}" >&2; bad=1; fi
  done < <(find "$APP" -type f -print0)
  if (( bad )); then exit 1; fi
fi
# No piece of code Faro built carries the folders it was built in (the debug map holds them, and the name of the home folder).
bash "$ROOT/desktop/scripts/no-build-paths.sh" "$APP" "$ROOT/" "$HOME/" || exit 1
# No piece of code links a library from outside macOS and the app itself (it would run here and fail at dyld elsewhere).
bash "$ROOT/desktop/scripts/check-dylibs.sh" "$APP" || exit 1
# Nothing in the app is only its owner's to read, or anyone else's to write (check-modes.sh says why it matters).
bash "$ROOT/desktop/scripts/check-modes.sh" "$APP" || exit 1
# A version to publish is started once, before Apple is asked to notarize it (release-mac.sh does it again once stapled).
[[ -z "${FARO_SIGN_TIMESTAMP:-}" ]] || bash "$ROOT/desktop/scripts/check-app-runs.sh" "$APP" || exit 1
if grep -q 'anchor apple generic' <<< "$(codesign -d -r- "$APP" 2>&1)"; then
  echo "signed with a stable identity and the hardened runtime: macOS permissions survive rebuilds"
else
  echo "signed ad hoc"
fi
echo "$APP_NAME $VERSION ($BUILD): $(cd "$(dirname "$APP")" && pwd)/$APP_NAME.app ($(du -sh "$APP" | cut -f1))"
