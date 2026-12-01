#!/bin/bash
# Exit 0 when native/tsnet/bin/faro-tsnet was built with a Go other than the one in <root>/.toolchain/go, so a Go
# update (its standard library carries the HTTP server on the tailnet and the TLS to the control plane) reaches the
# binary that ships even when no source changed. A date cannot say it: an unpacked toolchain keeps its release's dates.
# Exit 1 when it matches, or when there is nothing to compare (no toolchain, or no binary: build.sh handles those).
#
#   native/tsnet/toolchain-changed.sh [<root>]
set -euo pipefail
ROOT="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
GO="$ROOT/.toolchain/go/bin/go"
BIN="$ROOT/native/tsnet/bin/faro-tsnet"
[ -x "$GO" ] && [ -x "$BIN" ] || exit 1
built="$(GOTOOLCHAIN=local "$GO" version -m "$BIN" 2>/dev/null | sed -n '1s/^[^:]*:[[:space:]]*\(go[^[:space:]]*\).*/\1/p' || true)"
have="$(GOTOOLCHAIN=local "$GO" env GOVERSION 2>/dev/null || true)"
[ -n "$have" ] || exit 1
# A binary whose Go cannot be read is rebuilt: it is not known to be current.
[ "$built" != "$have" ]
