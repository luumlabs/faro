#!/bin/bash
# Tests build-ios-push.sh without Xcode, Node or the network: the script runs from a copy of the tree in a temporary
# folder with stand-ins for xcodebuild, npm, npx and node that only record how they were called, so what is checked
# is what the script asks of them: the interface built and synced before xcodebuild, the build number given to the
# extension and the archive, and the checks a --production build makes before anything is built (a clean tree that is
# exactly the public commit, the lockfile, the Go modules, an unedited libtailscale).
# Usage: mobile/scripts/test-build-ios-push.sh   (or: npm run test:build-push -w mobile)
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REAL_ROOT="$(cd "$HERE/../.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/faro-push-test.XXXXXX")"
[ -n "${KEEP:-}" ] || trap 'rm -rf "$TMP"' EXIT
failed=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; failed=1; }

new_tree() { # <name>: a tree the script runs in; prints its root
  local r="$TMP/$1"
  mkdir -p "$r/mobile/scripts" "$r/mobile/ios/App" "$r/native/ios" "$r/scripts" "$r/.toolchain/src/libtailscale" "$r/bin"
  cp "$HERE/build-ios-push.sh" "$HERE/check-tailscale-sources.sh" "$r/mobile/scripts/"
  mkdir -p "$r/native/ios/FaroTailscale" "$r/mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin"
  cp "$REAL_ROOT/native/ios/FaroTailscale/"*.swift "$r/native/ios/FaroTailscale/"
  cp "$REAL_ROOT/mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin/"*.swift "$r/mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin/"
  # What the public copy leaves out (publicar/exclude.txt) is in the tree but not in the public commit.
  mkdir -p "$r/publicar" "$r/interno"
  printf 'publicar/\ninterno/\n' >"$r/publicar/exclude.txt"
  echo private >"$r/interno/notas.txt"
  cp "$REAL_ROOT/scripts/public-tree-check.sh" "$REAL_ROOT/scripts/build-number.sh" "$r/scripts/"
  cp "$REAL_ROOT/native/ios/check-libtailscale-clean.sh" "$r/native/ios/"
  printf '#!/bin/bash\nexit 0\n' >"$r/mobile/scripts/ios-licenses.sh"
  printf '#!/bin/bash\nexit 0\n' >"$r/native/ios/check-tailscalekit.sh"
  chmod +x "$r/native/ios/"*.sh
  printf 'PRODUCT_BUNDLE_IDENTIFIER = test.faro\nDEVELOPMENT_TEAM = TEAM123456\n' >"$r/mobile/ios/App/Signing.local.xcconfig"
  printf 'export FARO_TOOLCHAIN=1\n' >"$r/.toolchain/env.sh"
  printf '.toolchain/\nbuild/\nbin/\ncalls.log\nout.log\nrc\nSigning.local.xcconfig\n' >"$r/.gitignore"
  for tool in xcodebuild npm npx node; do
    cat >"$r/bin/$tool" <<'STUB'
#!/bin/bash
echo "$(basename "$0") $*" >>"$FARO_CALLS"
case "$(basename "$0")" in
  node) [ -z "${FAKE_NODE_FAIL:-}" ] || case "$*" in *"$FAKE_NODE_FAIL"*) echo "node: differs"; exit 1 ;; esac ;;
  xcodebuild) case "$1" in archive) exit 1 ;; esac ;;
esac
exit 0
STUB
    chmod +x "$r/bin/$tool"
  done
  # The clock: asked for the UTC minute (what scripts/build-number.sh asks) it answers a fixed one and records how it was
  # asked; anything else is the real date.
  cat >"$r/bin/date" <<'STUB'
#!/bin/bash
if [ "$*" = "-u +%y%m%d%H%M" ]; then echo "date $*" >>"$FARO_CALLS"; echo 2611230930; else exec /bin/date "$@"; fi
STUB
  chmod +x "$r/bin/date"
  # The libtailscale checkout is a real repository, so the clean check is the real one.
  git -C "$r/.toolchain/src/libtailscale" init -q
  echo a >"$r/.toolchain/src/libtailscale/go.mod"
  git -C "$r/.toolchain/src/libtailscale" -c user.email=t@t -c user.name=t add . >/dev/null
  git -C "$r/.toolchain/src/libtailscale" -c user.email=t@t -c user.name=t commit -qm init
  git -C "$r" init -q
  git -C "$r" add -A >/dev/null
  git -C "$r" -c user.email=t@t -c user.name=t commit -qm init
  public_copy "$r"
  echo "$r"
}

# The public repository for a tree: what build-public.sh commits for HEAD (git archive, without exclude.txt). In
# $TMP/pub-<name>, which run() hands the script as FARO_PUBLIC_DIR.
public_copy() { # <root>
  local r="$1" p="$TMP/pub-$(basename "$1")"
  rm -rf "$p"
  mkdir -p "$p"
  git -C "$r" archive HEAD | tar -x -C "$p"
  rm -rf "$p/publicar" "$p/interno"
  git -C "$p" init -q
  git -C "$p" add -A >/dev/null
  git -C "$p" -c user.email=t@t -c user.name=t commit -qm public
}

run() { # <root> <args...>: runs the script, the calls it made in <root>/calls.log
  local r="$1"
  shift
  : >"$r/calls.log"
  FARO_PUBLIC_DIR="$TMP/pub-$(basename "$r")" FARO_CALLS="$r/calls.log" PATH="$r/bin:$PATH" bash "$r/mobile/scripts/build-ios-push.sh" "$@" >"$r/out.log" 2>&1
  echo $? >"$r/rc"
}
rc() { cat "$1/rc"; }
calls() { cat "$1/calls.log"; }

# 1. The interface is built and synced before any xcodebuild, in both modes.
R="$(new_tree order)"
run "$R" --production
first="$(grep -n '^xcodebuild' "$R/calls.log" | head -1 | cut -d: -f1)"
ui="$(grep -n '^npm run build -w ui' "$R/calls.log" | head -1 | cut -d: -f1)"
sync="$(grep -n '^npx cap sync ios' "$R/calls.log" | head -1 | cut -d: -f1)"
if [ -n "$first" ] && [ -n "$ui" ] && [ -n "$sync" ] && [ "$ui" -lt "$sync" ] && [ "$sync" -lt "$first" ]; then ok "production: ui build, cap sync, then xcodebuild"; else bad "production: ui build and cap sync must come before xcodebuild ($(calls "$R" | tr '\n' ';'))"; fi
run "$R"
first="$(grep -n '^xcodebuild' "$R/calls.log" | head -1 | cut -d: -f1)"
ui="$(grep -n '^npm run build -w ui' "$R/calls.log" | head -1 | cut -d: -f1)"
sync="$(grep -n '^npx cap sync ios' "$R/calls.log" | head -1 | cut -d: -f1)"
if [ -n "$first" ] && [ -n "$ui" ] && [ -n "$sync" ] && [ "$ui" -lt "$sync" ] && [ "$sync" -lt "$first" ]; then ok "install build: ui build, cap sync, then xcodebuild"; else bad "install build: ui build and cap sync must come before xcodebuild"; fi

# 2. The build number reaches the extension and the archive; without IOS_BUILD every build takes the UTC minute, the one to
# install too (each binary has a number of its own, and a later one a higher one); the one given wins.
R="$(new_tree number)"
IOS_BUILD=77 run "$R" --production
if python3 -c 'import plistlib,sys; p=plistlib.load(open(sys.argv[1], "rb")); sys.exit(p.get("destination") != "export" or p.get("uploadSymbols") is not False)' "$R/mobile/build/ExportOptions.plist"; then
  ok "App Store export keeps debugging symbols local"
else
  bad "the local IPA export must exclude debugging symbols from upload"
fi
if [ "$(grep -c '^xcodebuild .*FARO_DISTRIBUTION=app-store ' "$R/calls.log")" -eq 2 ]; then ok "the archive and notification extension select the App Store edition"; else bad "both targets of a distribution build must use StoreKit"; fi
n="$(grep '^xcodebuild' "$R/calls.log" | grep -c 'CURRENT_PROJECT_VERSION=77')"
t="$(grep -c '^xcodebuild' "$R/calls.log")"
if [ "$t" -eq 2 ] && [ "$n" -eq 2 ]; then ok "IOS_BUILD goes to the extension and the archive"; else bad "IOS_BUILD must reach both xcodebuild calls ($n of $t)"; fi
run "$R" --production
if [ "$(grep '^xcodebuild' "$R/calls.log" | grep -cE 'CURRENT_PROJECT_VERSION=2611230930( |$)')" -eq 2 ] && grep -qx 'date -u +%y%m%d%H%M' "$R/calls.log"; then ok "production without IOS_BUILD takes the UTC minute"; else bad "production without IOS_BUILD must take the UTC minute, a rising number"; fi
run "$R"
if [ "$(grep '^xcodebuild' "$R/calls.log" | grep -cE 'CURRENT_PROJECT_VERSION=2611230930( |$)')" -eq 2 ]; then ok "an install build takes the UTC minute too, not the project's 1"; else bad "an install build must carry a number of its own that rises ($(grep -c '^xcodebuild' "$R/calls.log") xcodebuild calls)"; fi
IOS_BUILD=77 run "$R"
if [ "$(grep -c '^xcodebuild .*FARO_DISTRIBUTION=github ' "$R/calls.log")" -eq 2 ]; then ok "both personal-install targets retain indefinite GitHub access"; else bad "a development push build must use the GitHub channel"; fi
if [ "$(grep '^xcodebuild' "$R/calls.log" | grep -c 'CURRENT_PROJECT_VERSION=77')" -eq 2 ] && ! grep -q '^date' "$R/calls.log"; then ok "an IOS_BUILD that is given wins over the clock"; else bad "IOS_BUILD must win, and the clock is not asked"; fi
IOS_BUILD=abc run "$R" --production
if [ "$(rc "$R")" = 2 ] && grep -q 'abc' "$R/out.log" && ! grep -q '^xcodebuild' "$R/calls.log"; then ok "a malformed IOS_BUILD is refused before building"; else bad "a malformed IOS_BUILD must stop the script with its value in the message"; fi

# 3. The checks of a --production build.
R="$(new_tree dirty)"
echo x >"$R/stray.txt"
run "$R" --production
if [ "$(rc "$R")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R/calls.log"; then ok "production refuses uncommitted changes"; else bad "production must refuse a dirty tree"; fi
run "$R"
if grep -q '^xcodebuild' "$R/calls.log"; then ok "an install build does not need a clean tree"; else bad "an install build must not check the tree"; fi

# The tree must be exactly the public commit: a committed change the public copy does not have is not uploaded.
R="$(new_tree public)"
echo more >"$R/mobile/ios/App/Extra.txt"
git -C "$R" add -A >/dev/null
git -C "$R" -c user.email=t@t -c user.name=t commit -qm "after the public copy"
run "$R" --production
if [ "$(rc "$R")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R/calls.log" && grep -q 'no es este código' "$R/out.log"; then ok "production refuses a tree that is not the public commit"; else bad "production must refuse a tree that differs from the public commit ($(cat "$R/out.log" | tr '\n' ';'))"; fi
run "$R"
if grep -q '^xcodebuild' "$R/calls.log"; then ok "an install build does not need to be the public commit"; else bad "an install build must not check the public commit"; fi
public_copy "$R"
run "$R" --production
if grep -q '^xcodebuild' "$R/calls.log" && grep -q 'es este código' "$R/out.log"; then ok "production goes on once the public copy has the same tree"; else bad "production must build when the tree is the public commit ($(cat "$R/out.log" | tr '\n' ';'))"; fi
old="$(git -C "$TMP/pub-public" rev-parse HEAD)"
echo again >"$R/mobile/ios/App/Extra.txt"
git -C "$R" -c user.email=t@t -c user.name=t commit -qam "another change"
public_copy "$R"
run "$R" --production --public-commit "$old"
if [ "$(rc "$R")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R/calls.log"; then ok "--public-commit names the commit it is compared with"; else bad "--public-commit must be the commit compared with"; fi
R2="$(new_tree nocopy)"
rm -rf "$TMP/pub-nocopy"
run "$R2" --production
if [ "$(rc "$R2")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R2/calls.log" && grep -q 'No encuentro el commit público' "$R2/out.log"; then ok "production refuses to build without a public copy to compare with"; else bad "production must refuse when there is no public commit"; fi
run "$R2" --public-commit abc
if [ "$(rc "$R2")" = 2 ] && ! grep -q '^xcodebuild' "$R2/calls.log"; then ok "--public-commit without --production is refused"; else bad "--public-commit needs --production"; fi

# A checkout of the public source itself (no publicar/) has no other copy to be compared with: it builds with --production
# after the dirty-tree check, and says so. Its other checks (lockfile, go modules) still run.
R3="$(new_tree opensource)"
git -C "$R3" rm -rq publicar >/dev/null
git -C "$R3" -c user.email=t@t -c user.name=t commit -qm "public source"
rm -rf "$TMP/pub-opensource"
run "$R3" --production
if grep -q '^xcodebuild' "$R3/calls.log" && grep -q 'código público' "$R3/out.log"; then ok "production builds from the public source itself, with no copy to compare"; else bad "production must build from a checkout without publicar/ ($(cat "$R3/out.log" | tr '\n' ';'))"; fi
echo x >"$R3/stray.txt"
run "$R3" --production
if [ "$(rc "$R3")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R3/calls.log"; then ok "the public source still refuses uncommitted changes"; else bad "a checkout without publicar/ must still refuse a dirty tree"; fi
rm "$R3/stray.txt"
FAKE_NODE_FAIL=lockfile-check run "$R3" --production
if [ "$(rc "$R3")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R3/calls.log"; then ok "the public source still checks the lockfile"; else bad "a checkout without publicar/ must still run lockfile-check"; fi

R="$(new_tree lock)"
FAKE_NODE_FAIL=lockfile-check run "$R" --production
if [ "$(rc "$R")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R/calls.log"; then ok "production refuses node_modules that differ from the lockfile"; else bad "production must run lockfile-check and stop"; fi

R="$(new_tree gomod)"
FAKE_NODE_FAIL=gomod-check run "$R" --production
if [ "$(rc "$R")" = 2 ] && grep -q 'gomod-check.mjs .*libtailscale --ios' "$R/calls.log" && ! grep -qE '^(xcodebuild|npm|npx)' "$R/calls.log"; then ok "production refuses Go modules that differ from go.sum"; else bad "production must run gomod-check --ios on libtailscale and stop"; fi

R="$(new_tree edited)"
echo b >"$R/.toolchain/src/libtailscale/go.mod"
run "$R" --production
if [ "$(rc "$R")" = 2 ] && ! grep -qE '^(xcodebuild|npm|npx)' "$R/calls.log"; then ok "production refuses an edited libtailscale checkout"; else bad "production must refuse an edited libtailscale"; fi
echo a >"$R/.toolchain/src/libtailscale/go.mod"
echo extra >"$R/.toolchain/src/libtailscale/faro_nologs.go"
run "$R" --production
if grep -q '^xcodebuild' "$R/calls.log"; then ok "Faro's own untracked additions to libtailscale do not count"; else bad "untracked files in libtailscale must not stop the build"; fi

# C108: even a committed public tree must not ship an older Capacitor copy of the native tunnel.
R="$(new_tree drift)"
echo '// drift fixture' >>"$R/mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin/LoopbackForwarder.swift"
git -C "$R" add -A
git -C "$R" -c user.email=t@t -c user.name=t commit -qm drift
public_copy "$R"
for mode in production development; do
  if [ "$mode" = production ]; then run "$R" --production; else run "$R"; fi
  if [ "$(rc "$R")" = 2 ] && grep -q LoopbackForwarder.swift "$R/out.log" && ! grep -qE '^(node|xcodebuild|npm|npx)' "$R/calls.log"; then ok "$mode refuses drift before building"; else bad "$mode must refuse drift"; fi
done

# 4. CI runs the iPhone's notice, push-environment and build-script tests, not only the signing core.
for t in test:secure test:notices test:aps test:build-push; do
  if grep -q "npm run $t -w mobile" "$REAL_ROOT/.github/workflows/ci.yml"; then ok "CI runs $t"; else bad "CI must run $t"; fi
done

[ $failed -eq 0 ] && echo "all passed" || { echo "FAILED"; exit 1; }
