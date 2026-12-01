#!/bin/bash
# Build the Apple silicon runtime from the same upstream source as the Debian runtime.
set -euo pipefail
archive="${1:?Pass the upstream node-v26.13.0.tar.xz and the new output directory}"
out="${2:?Pass a new directory for the runtime and both notices}"
jobs="${FARO_NODE_JOBS:-4}"
[[ "$(uname -s)/$(uname -m)" == Darwin/arm64 ]] || { echo 'This recipe requires Apple silicon.' >&2; exit 1; }
[[ "$jobs" =~ ^[1-9][0-9]*$ ]] || { echo 'FARO_NODE_JOBS must be a positive integer.' >&2; exit 1; }
[[ ! -e "$out" && ! -L "$out" ]] || { echo 'The output already exists.' >&2; exit 1; }
recipe="$(cd "$(dirname "$0")" && pwd -P)"
# The Cargo registry for this Node version is included in its verified source archive.
for tool in python3 ninja cargo rustc; do
  command -v "$tool" >/dev/null || { echo "Missing build tool: $tool" >&2; exit 1; }
done
[[ "$(rustc --version)" == 'rustc 1.91.1 '* ]] || { echo 'This recipe uses rustc 1.91.1.' >&2; exit 1; }
read -r expected release < "$recipe/node-source.sha256"
actual="$(shasum -a 256 < "$archive")"
[[ "${actual%% *}" == "$expected" ]] || { echo 'Unexpected Node source digest.' >&2; exit 1; }
dest="$(cd "$(dirname "$out")" && pwd -P)/$(basename "$out")"
work="$(mktemp -d /private/tmp/faro-node-mac.XXXXXXXX)"
trap 'rm -rf "$work"' EXIT
stage="$(mktemp -d "$(dirname "$dest")/.faro-node.XXXXXXXX")"
trap 'rm -rf "$work" "$stage"' EXIT
tar -xf "$archive" -C "$work"
cd "$work/${release%.tar.xz}"
python3 "$recipe/prepare-notices.py" . arm64 --platform darwin
export CC=clang CXX=clang++ CARGO_NET_OFFLINE=true
export CFLAGS="-ffile-prefix-map=$work=/src" CXXFLAGS="-ffile-prefix-map=$work=/src" RUSTFLAGS="--remap-path-prefix=$work=/src"
./configure --ninja --without-npm --v8-enable-temporal-support
ninja -C out/Release -j "$jobs" node
install -m 0755 out/Release/node "$stage/node"
strip -x "$stage/node"
codesign --force --sign - "$stage/node"
install -m 0644 Node-LICENSE OPENSSL-NOTICE "$stage/"
"$stage/node" "$recipe/verify.mjs" arm64 "$stage" darwin
bash "$recipe/../../../desktop/scripts/check-dylibs.sh" "$stage/node"
# Rename inside the output filesystem after validation. An existing directory is never replaced.
python3 - "$stage" "$dest" <<'PY'
import os
import sys
source, target = sys.argv[1:]
if os.path.lexists(target):
    raise SystemExit("Output appeared while the runtime was building")
os.rename(source, target)
PY
