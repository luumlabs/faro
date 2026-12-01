#!/bin/sh
# Read the synthetic phone photo on the installed base or inside the running OCI container.
set -eu
fixture=$(dirname "$0")/../test/fixtures/camera-colours.heic
"$@" sh -ec '
  dir=$(mktemp -d)
  cleanup() { rm -rf -- "$dir"; }
  trap cleanup EXIT
  cat > "$dir/camera.heic"
  /usr/bin/vipsthumbnail --size "2048x2048>" --output "$dir/received.jpg[Q=85,strip]" "$dir/camera.heic"
  test "$(/usr/bin/vipsheader -f width "$dir/received.jpg")" = 96
  test "$(/usr/bin/vipsheader -f height "$dir/received.jpg")" = 48
' < "$fixture"
