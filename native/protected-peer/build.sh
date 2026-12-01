#!/bin/zsh
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
NODE_INCLUDE="$(cd "$(dirname "$(node -p process.execPath)")/../include/node" && pwd)"
xcrun clang++ -std=c++17 -ObjC++ -fobjc-arc -O2 -Wall -Wextra -Werror -mmacosx-version-min=14.0 \
  -bundle -undefined dynamic_lookup -I"$NODE_INCLUDE" -framework Foundation -framework Security -lbsm \
  peer.mm -o bin/faro_protected_peer.node
# Packaging replaces this development signature with Faro's stable identity.
codesign --force --sign - bin/faro_protected_peer.node
