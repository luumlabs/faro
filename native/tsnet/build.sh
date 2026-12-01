#!/bin/bash
# Builds the Faro private tunnel for macOS or Linux with the project-local Go
# toolchain in <root>/.toolchain/go. GOPATH, GOCACHE and GOMODCACHE are kept
# under <root>/.toolchain so nothing is written to the user's home.
#
#   native/tsnet/build.sh          # macOS package target, or the native Linux architecture
#   native/tsnet/build.sh setup    # prepare the local Go environment for the iOS framework
#   native/tsnet/build.sh test     # vet + tests on this host, then its usual build
#   native/tsnet/build.sh linux/amd64  # cross-build, also accepts linux/arm64
#
# Offline by default (GOPROXY=off: the modules are already in .toolchain/gopath)
# and reproducible (-trimpath, no build id). To fetch modules the first time:
#   GOPROXY= native/tsnet/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TC="$ROOT/.toolchain"

if [ ! -x "$TC/go/bin/go" ]; then
  cat >&2 <<EOF
error: Go toolchain not found at $TC/go
Download the Go version in native/tsnet/go.mod for this host from https://go.dev/dl/,
verify its sha256 against https://go.dev/dl/?mode=json, then:
  mkdir -p "$TC" && tar -xzf go<version>.<os>-<arch>.tar.gz -C "$TC"
EOF
  exit 1
fi
if [ ! -f "$TC/env.sh" ]; then
  cat > "$TC/env.sh" <<'EOF'
# Source this file to use the project-local Go toolchain.
# Everything (GOPATH, build cache, module cache) stays under <root>/.toolchain.
_faro_tc_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
export PATH="$_faro_tc_dir/go/bin:$PATH"
export GOPATH="$_faro_tc_dir/gopath"
export GOCACHE="$_faro_tc_dir/gocache"
export GOMODCACHE="$_faro_tc_dir/gopath/pkg/mod"
export GOTOOLCHAIN=local
unset _faro_tc_dir
EOF
fi
if [ "$#" -eq 1 ] && [ "$1" = setup ]; then exit 0; fi
# shellcheck source=/dev/null
source "$TC/env.sh"
export GOPROXY="${GOPROXY-off}"
# vet and test what ships: the binary is built without cgo (with it, tailscale
# wants modules that are not in .toolchain/gopath, and vet stops there).
export CGO_ENABLED=0
export GOFLAGS="${GOFLAGS:-} -mod=readonly"

cd "$HERE"
if [ ! -f go.mod ] || [ ! -f go.sum ]; then python3 prepare-module.py --go "$(command -v go)"; fi
if [ "$#" -gt 1 ]; then echo "Expected at most one target or test" >&2; exit 2; fi
host_os=$(go env GOHOSTOS)
host_arch=$(go env GOHOSTARCH)
case "${1:-}" in
  ''|test)
    if [ "$host_os" = darwin ]; then target=darwin/arm64; else target="$host_os/$host_arch"; fi ;;
  darwin/arm64|linux/amd64|linux/arm64) target=$1 ;;
  *) echo "Usage: $0 [setup|test|darwin/arm64|linux/amd64|linux/arm64]" >&2; exit 2 ;;
esac
case "$target" in
  darwin/arm64) out=bin/faro-tsnet ;;
  linux/amd64|linux/arm64) out="bin/linux-${target#*/}/faro-tsnet" ;;
  *) echo "Unsupported tunnel target: $target" >&2; exit 2 ;;
esac
mkdir -p "$(dirname "$out")"
stage=$(mktemp -d "$PWD/${out%/*}/.build.XXXXXX")
trap 'rm -rf "$stage"' EXIT
go run ./buildtools/wireguard-init.go "$(command -v go)" "$stage"
export GOWORK="$stage/go.work"
if [ "${1:-}" = test ]; then
  GOOS="$host_os" GOARCH="$host_arch" go vet -tags ts_omit_webclient ./...
  GOOS="$host_os" GOARCH="$host_arch" go test -tags ts_omit_webclient -count=1 ./...
fi

GOOS="${target%/*}" GOARCH="${target#*/}" \
  go build -buildvcs=false -tags ts_omit_webclient -trimpath -ldflags "-s -w -buildid=" -o "$stage/faro-tsnet" .
bash "$HERE/check-no-webclient.sh" "$stage/faro-tsnet"
mv -f "$stage/faro-tsnet" "$out"
echo "built $HERE/$out ($target, $(go version | awk '{print $3}'), tailscale.com $(go list -m -f '{{.Version}}' tailscale.com))"
