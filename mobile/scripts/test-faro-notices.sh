#!/bin/bash
# Tests on macOS the notice code the app and its notification extension share (mobile/ios/App/Shared): how the
# server's /api/push/fetch answer decodes, the identifiers a notice gets (the web view's numericId), the buttons of a
# question and what a lock-screen button answers. The fixture of the server's answer is checked against the real one
# by server/test/avisos-fuera.test.ts.
# Usage: mobile/scripts/test-faro-notices.sh   (or: npm run test:notices -w mobile)
set -euo pipefail
MOBILE="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$MOBILE/build"
LOG="$MOBILE/build/faro-notices-test.log"
set +e
swift test --package-path "$MOBILE/ios/App/Shared" --scratch-path "$MOBILE/build/faro-notices-swiftpm" >"$LOG" 2>&1
rc=$?
set -e
grep -E "error:|Test Case .*(passed|failed|skipped)|Executed" "$LOG" | grep -v "started" || true
if [ $rc -ne 0 ]; then echo "swift test FAILED (see $LOG)"; exit $rc; fi
swiftc "$MOBILE/ios/App/Shared/FaroNoticeShared.swift" \
    "$MOBILE/ios/App/FaroNoticesService/NotificationService.swift" \
    "$MOBILE/ios/Tests/NotificationDeliveryChecks.swift" -o "$MOBILE/build/faro-notice-delivery-test"
"$MOBILE/build/faro-notice-delivery-test"
