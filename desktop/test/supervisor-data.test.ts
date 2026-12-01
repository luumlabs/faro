import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = readFileSync(new URL('../../scripts/faro-supervisor.sh', import.meta.url), 'utf8')
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

test('C052: the installed supervisor reads shell-looking config and state as data, never runs them', () => {
  const root = mkdtempSync(join(tmpdir(), 'faro-supervisor-data-'))
  const sup = join(root, 'supervisor')
  mkdirSync(sup)
  const marker = join(root, 'EXECUTED')
  const app = join(root, "Owner's Faro $(touch EXECUTED).app")
  writeFileSync(join(sup, 'config'), `APP=${quoted(app)}\nHEALTH_URL='http://127.0.0.1:1/api/health'\n/usr/bin/touch '${marker}'\n`)
  writeFileSync(join(sup, 'state'), `STATUS=$(touch '${marker}')\nFAILURES=$(touch '${marker}')\nLAUNCHES=0009\nLAST_OK=999999999999999999999999\nHEALTH=ok\n/usr/bin/touch '${marker}'\n`)
  try {
    const prefix = script.slice(0, script.indexOf('APP_NAME='))
    const parsed = execFileSync('/bin/bash', ['-s'], { input: prefix + '\nprintf "%s" "$APP"\n', env: { HOME: root, FARO_DATA_DIR: root }, encoding: 'utf8', cwd: root })
    assert.equal(parsed, app, 'old installer quotes, apostrophes and literal substitutions survive exactly')
    execFileSync('/bin/bash', [new URL('../../scripts/faro-supervisor.sh', import.meta.url).pathname, '--once'], { env: { HOME: root, FARO_DATA_DIR: root }, encoding: 'utf8', cwd: root })
    assert.equal(existsSync(marker), false)
    const state = readFileSync(join(sup, 'state'), 'utf8')
    assert.match(state, /^STATUS=paused$/m, 'no stay-running marker: no app is opened')
    assert.match(state, /^FAILURES=0$/m)
    assert.match(state, /^LAUNCHES=9$/m)
    assert.match(state, /^LAST_OK=0$/m)
  } finally { rmSync(root, { recursive: true, force: true }) }
})


test('C052: installer-quoted paths retain embedded newlines, including next to escaped apostrophes, without executing substitutions', () => {
  const root = mkdtempSync(join(tmpdir(), 'faro-supervisor-lines-'))
  const sup = join(root, 'supervisor'); mkdirSync(sup)
  try {
    const names = ["Owner's\nOther Faro.app", "Owner'\nFaro.app", "Owner\n'Faro.app", "'\n'Faro.app", "Owner\nHEALTH_URL=wrong\nFaro.app", "Owner'\n$(touch EXECUTED)\nFaro.app", "Owner\\'\nFaro.app", "Owner\n\nFaro.app"]
    const prefix = script.slice(0, script.indexOf('APP_NAME='))
    for (const name of names) {
      const app = join(root, name)
      writeFileSync(join(sup, 'config'), `APP=${quoted(app)}\nHEALTH_URL='http://127.0.0.1:1/api/health'\n`)
      const parsed = execFileSync('/bin/bash', ['-s'], { input: prefix + '\nprintf "%s\\0%s" "$APP" "$HEALTH_URL"\n', env: { HOME: root, FARO_DATA_DIR: root }, encoding: 'utf8', cwd: root }).split('\0')
      assert.deepEqual(parsed, [app, 'http://127.0.0.1:1/api/health'])
      assert.equal(existsSync(join(root, 'EXECUTED')), false)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
