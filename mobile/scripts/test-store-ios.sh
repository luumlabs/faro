#!/bin/bash
# Supply an existing simulator's UDID as a model. Only the new, disposable simulator is modified.
set -euo pipefail
mobile="$(cd "$(dirname "$0")/.." && pwd)"
project="$mobile/ios/App/App.xcodeproj"
template="${1:?Usage: bash mobile/scripts/test-store-ios.sh <iOS-simulator-UDID>}"
model="$(xcrun simctl list devices available -j | node -e '
  let input = ""; process.stdin.on("data", data => input += data);
  process.stdin.on("end", () => {
    for (const [runtime, devices] of Object.entries(JSON.parse(input).devices)) {
      const device = devices.find(item => item.udid === process.argv[1]);
      if (device && runtime.includes(".iOS-")) { console.log(device.deviceTypeIdentifier, runtime); return; }
    }
    console.error("No available iOS simulator matches that UDID."); process.exitCode = 1;
  });' "$template")"
read -r device_type runtime <<< "$model"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/faro-store-test.XXXXXX")"
device="$(xcrun simctl create "Faro StoreKit QA" "$device_type" "$runtime")"
cleanup() {
  xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
  xcrun simctl delete "$device" || true
  rm -rf "$scratch/DerivedData"
}
trap cleanup EXIT
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b > "$scratch/boot.log"
(cd "$mobile/.." && npm run build -w ui && npm run sync -w mobile) > "$scratch/ui.log" 2>&1
args=(-project "$project" -scheme StoreTests -derivedDataPath "$scratch/DerivedData" -clonedSourcePackagesDirPath "$mobile/build/SourcePackages" -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO -test-timeouts-enabled YES -default-test-execution-time-allowance 60 -maximum-test-execution-time-allowance 90)
run_xcode() {
  local step="$1"
  shift
  if ! xcodebuild "$@" "${args[@]}" > "$scratch/$step.log" 2>&1; then
    grep -E 'error:|failed|TEST FAILED' "$scratch/$step.log" | tail -12 >&2 || true
    echo "Xcode log: $scratch/$step.log" >&2
    return 1
  fi
}
run_xcode prepare test -only-testing:StoreTests/StoreCatalogueTests FARO_DISTRIBUTION=app-store
# Each scenario is a different purchaser. Xcode reuses transaction IDs when its ledger
# is cleared. Relaunch the test host so an observer from one account cannot finish
# a transaction belonging to the next. Use Xcode's inventory so new cases run too.
run_xcode inventory test-without-building -enumerate-tests -test-enumeration-style flat -test-enumeration-format text \
  -test-enumeration-output-path "$scratch/tests.txt" -only-testing:StoreTests/StoreTests -only-testing:StoreTests/ScheduleTests FARO_DISTRIBUTION=app-store
checkout_logs=()
while read -r test_id || [[ -n "$test_id" ]]; do
  [[ "$test_id" == *'()' ]] || continue
  test_id="${test_id%\(\)}"
  case "$test_id" in
    StoreTests/StoreTests/test*|StoreTests/ScheduleTests/test*) ;;
    *) continue ;;
  esac
  step="checkout-${test_id##*/}"
  run_xcode "$step" test-without-building "-only-testing:$test_id" FARO_DISTRIBUTION=app-store
  if ! grep -Eq "^Test Case .* passed \(" "$scratch/$step.log"; then
    echo "Xcode did not verify $test_id: $scratch/$step.log" >&2
    exit 1
  fi
  checkout_logs+=("$scratch/$step.log")
done < "$scratch/tests.txt"
if (( ${#checkout_logs[@]} == 0 )); then echo "Xcode did not enumerate any checkout tests: $scratch/tests.txt" >&2; exit 1; fi
run_xcode github test -only-testing:StoreTests/CommunityStoreTests
grep -E '^Test Case .* passed|TEST SUCCEEDED' "${checkout_logs[@]}" "$scratch/github.log"
echo "Verified the App Store and GitHub editions on $device_type. Logs: $scratch"
