import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('the local launcher delegates only subscription login to Claude Code in the caller’s terminal', t => {
  const base = mkdtempSync(join(tmpdir(), 'faro cli '))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const bin = join(base, 'bin')
  mkdirSync(bin)
  for (const [source, name] of [['macos/faro-server', 'faro-server'], ['claude-login.command', 'claude-login.command']]) {
    const target = join(bin, name!)
    copyFileSync(new URL('../deploy/' + source, import.meta.url), target)
    chmodSync(target, 0o755)
  }
  const cli = join(bin, 'claude')
  writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "$@" > "$TEST_ARGS"\nexit 17\n', { mode: 0o755 })
  const entry = join(base, 'faro-server')
  symlinkSync('bin/faro-server', entry)
  const output = join(base, 'args')
  const env = { PATH: bin + ':/usr/bin:/bin', HOME: base, TEST_ARGS: output }
  const run = spawnSync(entry, ['claude', 'login'], { env, encoding: 'utf8' })
  assert.equal(run.status, 17)
  assert.equal(run.stdout, '')
  assert.equal(readFileSync(output, 'utf8'), 'auth\nlogin\n--claudeai\n')
  writeFileSync(output, '')
  assert.equal(spawnSync(join(bin, 'claude-login.command'), ['unexpected'], { env }).status, 2)
  assert.equal(readFileSync(output, 'utf8'), '')
})
