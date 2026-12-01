#!/bin/sh
set -eu
arch=$(dpkg --print-architecture)
jobs=${FARO_NODE_JOBS:-3}
case "$jobs" in ''|0*|*[!0-9]*) echo "FARO_NODE_JOBS must be a positive integer." >&2; exit 1 ;; esac
read -r _ archive < /recipe/node-source.sha256
name=${archive%.tar.xz}
mkdir -p /build /runtime
cd /build
curl --fail --show-error --silent --location --retry 3 --proto '=https' --proto-redir '=https' \
  --output "$name.tar.xz" "https://nodejs.org/dist/${name#node-}/$archive"
sha256sum --check --status /recipe/node-source.sha256
tar --no-same-owner -xJf "$name.tar.xz"
cd "$name"
python3 /recipe/prepare-notices.py . "$arch"
export PATH="/opt/rust/bin:$PATH" LD_LIBRARY_PATH=/opt/rust/lib CC=clang-19 CXX=clang++-19 LDFLAGS=-fuse-ld=lld-19 CARGO_NET_OFFLINE=true
./configure --ninja --without-npm --v8-enable-temporal-support
ninja -C out/Release -j "$jobs" node
install -m 0755 out/Release/node /runtime/node
strip --strip-unneeded /runtime/node
install -m 0644 Node-LICENSE /runtime/Node-LICENSE
install -m 0644 OPENSSL-NOTICE /runtime/OPENSSL-NOTICE
/runtime/node /recipe/verify.mjs "$arch" /runtime
# Only the legal notice carries the complete assembly attributions.
grep -aq 'CRYPTOGAMS by ' /runtime/OPENSSL-NOTICE
if grep -aq 'CRYPTOGAMS by ' /runtime/node; then echo 'Attribution still embedded in executable.' >&2; exit 1; fi
