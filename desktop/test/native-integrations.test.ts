import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Exercise the orchestration only: these stand-ins cannot sign code, launch a helper or touch any app.
test('C076: native checks run when available, list missing coverage, and propagate either failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'faro-native-check-'))
  const script = (file: string, body: string) => {
    const path = join(root, file)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, '#!/bin/bash\n' + body + '\n'); chmodSync(path, 0o755)
  }
  try {
    mkdirSync(join(root, 'scripts'))
    copyFileSync(new URL('../../scripts/check-native-integrations.sh', import.meta.url), join(root, 'scripts/check-native-integrations.sh'))
    script('bin/uname', 'echo Darwin')
    script('bin/swift', 'exit 0')
    script('desktop/scripts/signing-identity.sh', 'echo "$TEST_IDENTITY"')
    script('native/protected-peer/test-signed-peer.sh', 'echo signed-peer >> "$TEST_LOG"; exit "${TEST_PEER_EXIT:-0}"')
    script('bin/node', 'echo "macctl=$FARO_MACCTL_IT $*" >> "$TEST_LOG"; if [[ "$TEST_SKIP" == 1 ]]; then echo "ℹ skipped 1"; fi; exit "${TEST_MAC_EXIT:-0}"')
    const log = join(root, 'calls')
    const run = (extra: Record<string, string>) => {
      rmSync(log, { force: true })
      const r = spawnSync('/bin/bash', [join(root, 'scripts/check-native-integrations.sh')], { encoding: 'utf8', env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin`, TEST_LOG: log, ...extra } })
      return { ...r, calls: readFileSync(log, 'utf8') }
    }
    const good = run({ TEST_IDENTITY: 'synthetic-identity' })
    assert.equal(good.status, 0, good.stdout + good.stderr)
    assert.match(good.calls, /signed-peer/)
    assert.match(good.calls, /macctl=1 server\/test\/hermetico.mjs server\/test\/macctl-integracion.test.ts/)
    const missing = run({ TEST_SKIP: '1' })
    assert.equal(missing.status, 0)
    assert.match(missing.stdout, /Sin comprobar: signed-peer/)
    assert.match(missing.stdout, /Sin comprobar: macctl real/)
    assert.doesNotMatch(missing.calls, /signed-peer/)
    assert.equal(run({ TEST_IDENTITY: 'synthetic', TEST_PEER_EXIT: '4' }).status, 1)
    assert.equal(run({ TEST_MAC_EXIT: '5' }).status, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
