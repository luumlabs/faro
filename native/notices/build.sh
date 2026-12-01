#!/bin/zsh
# Builds bin/faro_notices.node: a Node-API add-on that asks macOS, from inside Faro's main process, whether Faro may
# notify (UNUserNotificationCenter getNotificationSettings; never requestAuthorization, so never a prompt).
# Node-API is ABI-stable: one binary for Electron's main process and for Node (the tests). The headers come with
# Node. desktop/scripts/assemble-mac.sh copies it into the app and signs it with Faro's certificate (hardened
# runtime, library validation); here it is signed ad hoc for development.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
NODE_INCLUDE="$(cd "$(dirname "$(node -p process.execPath)")/../include/node" && pwd)"
xcrun clang++ -std=c++17 -ObjC++ -fobjc-arc -O2 -Wall -mmacosx-version-min=14.0 -arch arm64 -arch x86_64 \
  -bundle -undefined dynamic_lookup -DNODE_GYP_MODULE_NAME=faro_notices \
  -I"$NODE_INCLUDE" -framework Foundation -framework UserNotifications \
  notices.mm -o bin/faro_notices.node
codesign --force --sign - bin/faro_notices.node
echo "built $(pwd)/bin/faro_notices.node"
