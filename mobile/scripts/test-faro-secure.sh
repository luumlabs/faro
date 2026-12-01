#!/bin/bash
# Tests the faro-secure signing core on macOS and cross-checks with Node:
#   1. `swift test` of FaroSecureCore (software key path; Secure Enclave path too when
#      this Mac has one): signatures verify with CryptoKit and Security.framework, and
#      SPKI / ECDSA DER encodings round-trip.
#   2. The tests export public keys + signatures to a temp dir and Node verifies them
#      exactly like the server (server/src/gate/approvals.ts):
#      crypto.verify('sha256', msg, createPublicKey({format:'der', type:'spki'}), derSig)
# Usage: mobile/scripts/test-faro-secure.sh   (or: npm run test:secure -w mobile)
set -euo pipefail
MOBILE="$(cd "$(dirname "$0")/.." && pwd)"
EXPORT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/faro-secure.XXXXXX")"
trap 'rm -rf "$EXPORT_DIR"' EXIT

echo "=== swift test (FaroSecureCore, macOS) ==="
mkdir -p "$MOBILE/build"
LOG="$MOBILE/build/faro-secure-test.log"
set +e
FARO_SECURE_CORE_ONLY=1 FARO_SECURE_EXPORT_DIR="$EXPORT_DIR" \
  swift test \
    --package-path "$MOBILE/plugins/faro-secure" \
    --scratch-path "$MOBILE/build/faro-secure-swiftpm" >"$LOG" 2>&1
rc=$?
set -e
grep -E "error:|Test Case .*(passed|failed|skipped)|Executed|Test Suite 'All tests'" "$LOG" | grep -v "started" || true
if [ $rc -ne 0 ]; then echo "swift test FAILED (see $LOG)"; exit $rc; fi

echo "=== Node crypto.verify (as the Faro server does) ==="
node -e '
const { createPublicKey, verify } = require("node:crypto");
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[1];
const prefixes = fs.readdirSync(dir).filter(f => f.endsWith("-publicKey.b64")).map(f => f.replace(/-publicKey\.b64$/, ""));
if (!prefixes.length) { console.error("no exported keys in", dir); process.exit(1); }
let failed = 0;
for (const p of prefixes.sort()) {
  const read = (n) => fs.readFileSync(path.join(dir, `${p}-${n}`), "utf8");
  const key = createPublicKey({ key: Buffer.from(read("publicKey.b64"), "base64"), format: "der", type: "spki" });
  const sig = Buffer.from(read("signature.b64"), "base64");
  const msg = Buffer.from(read("message.txt"));
  const ok = verify("sha256", msg, key, sig);
  const tampered = verify("sha256", Buffer.concat([msg, Buffer.from("x")]), key, sig);
  const jwk = key.export({ format: "jwk" });
  console.log(`${p}: curve=${jwk.crv} sigBytes=${sig.length} verify=${ok} tamperedVerify=${tampered}`);
  if (!ok || tampered || jwk.crv !== "P-256") failed++;
}
if (failed) { console.error(`${failed} FAILED`); process.exit(1); }
console.log("ALL OK");
' "$EXPORT_DIR"
