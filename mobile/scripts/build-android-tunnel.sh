#!/usr/bin/env bash
set -euo pipefail
root_dir=$(cd "$(dirname "$0")/../.." && pwd)
ndk_dir=${ANDROID_NDK_HOME:-${ANDROID_HOME:?Set ANDROID_HOME}/ndk/27.3.13750724}
case "$(uname -s)" in
  Darwin) host=darwin-x86_64 ;;
  Linux) host=linux-x86_64 ;;
  *) echo "Build the Android tunnel on Linux or macOS." >&2; exit 1 ;;
esac
go_bin=${FARO_GO:-go}
if [[ -x "$root_dir/.toolchain/go/bin/go" && -z "${FARO_GO:-}" ]]; then go_bin="$root_dir/.toolchain/go/bin/go"; fi
out="$root_dir/mobile/android/app/build/generated/faroJni"
mkdir -p "$out"
temp=$(mktemp -d "$out/.build.XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
cd "$root_dir/native/tsnet"
if [[ ! -f go.mod || ! -f go.sum ]]; then python3 prepare-module.py --go "$go_bin"; fi
if [[ $# -eq 0 ]]; then set -- arm64-v8a armeabi-v7a x86_64; fi
"$go_bin" run -mod=readonly ./buildtools/wireguard-init.go "$go_bin" "$temp"
export GOWORK="$temp/go.work"
for abi in "$@"; do
  case "$abi" in
    arm64-v8a) arch=arm64; target=aarch64-linux-android ;;
    armeabi-v7a) arch=arm; target=armv7a-linux-androideabi ;;
    x86_64) arch=amd64; target=x86_64-linux-android ;;
    *) echo "Unknown Android ABI: $abi" >&2; exit 1 ;;
  esac
  mkdir -p "$temp/$abi"
  compiler="$ndk_dir/toolchains/llvm/prebuilt/$host/bin/${target}24-clang"
  CC="$compiler" GOOS=android GOARCH="$arch" GOARM=7 CGO_ENABLED=1 GOTOOLCHAIN=local \
    "$go_bin" build -buildvcs=false -mod=readonly -tags ts_omit_webclient -trimpath -buildmode=c-shared \
    -ldflags="-s -w -buildid= -extldflags=-Wl,-z,max-page-size=16384" -o "$temp/$abi/libfaronet.so" ./androidjni
  bash check-no-webclient.sh "$temp/$abi/libfaronet.so"
  mkdir -p "$out/$abi"
  mv "$temp/$abi/libfaronet.so" "$out/$abi/libfaronet.so"
done
