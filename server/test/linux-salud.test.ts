// The Linux base under systemd (server/deploy/debian). A base that is running but no longer answers never exits, so
// Restart=on-failure alone never brought it back: now three checks in a row that find it so restart it
// (faro-server-health, every minute), as the Mac's supervisor does. One that is starting, stopping or stopped on purpose
// is left alone. And opening a big database gets the time the Mac gives it, not systemd's 90 seconds, which killed it
// and started it over in a loop. The check runs here with stand-ins for systemctl and faro-server on its PATH.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const debian = fileURLToPath(new URL('../deploy/debian/', import.meta.url))
const read = (path: string) => readFileSync(path, 'utf8')

function base(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-salud-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const calls = join(dir, 'calls.log')
  const state = join(dir, 'state')
  const answers = join(dir, 'answers')
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "systemctl $*" >> '${calls}'\nif [ "$2" = show ]; then cat '${state}'; fi\n`)
  writeFileSync(join(bin, 'faro-server'), `#!/bin/sh\necho "faro-server $*" >> '${calls}'\n[ -f '${answers}' ]\n`)
  chmodSync(join(bin, 'systemctl'), 0o755)
  chmodSync(join(bin, 'faro-server'), 0o755)
  return {
    /** How the unit stands for systemd (active, activating, deactivating, inactive, failed). */
    is: (s: string) => writeFileSync(state, `${s}\n`),
    answering: (yes: boolean) => (yes ? writeFileSync(answers, '') : rmSync(answers, { force: true })),
    check: () => {
      const r = spawnSync('/bin/sh', [join(debian, 'faro-server-health')], { env: { PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: dir }, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
    },
    restarts: () => (existsSync(calls) ? read(calls) : '').split('\n').filter((l) => l === 'systemctl --user restart faro-server.service').length,
    checked: () => (existsSync(calls) ? read(calls) : '').split('\n').filter((l) => l === 'faro-server health').length,
  }
}

test('a base running that does not answer is restarted at the third check in a row, and only then', (t) => {
  const b = base(t)
  b.is('active')
  b.answering(false)
  b.check()
  b.check()
  assert.equal(b.restarts(), 0, 'two checks are not enough: a busy minute is not a hung base')
  b.check()
  assert.equal(b.restarts(), 1)
  b.check()
  assert.equal(b.restarts(), 1, 'the count starts again after a restart')
})

test('an answer in between starts the count again', (t) => {
  const b = base(t)
  b.is('active')
  b.answering(false)
  b.check()
  b.check()
  b.answering(true)
  b.check()
  b.answering(false)
  b.check()
  b.check()
  assert.equal(b.restarts(), 0)
})

test('a base that is starting, stopping or stopped on purpose is left alone, not even asked', (t) => {
  const b = base(t)
  b.answering(false)
  for (const state of ['activating', 'deactivating', 'inactive', 'failed']) {
    b.is(state)
    for (let i = 0; i < 4; i++) b.check()
  }
  assert.equal(b.checked(), 0)
  assert.equal(b.restarts(), 0)
  // Two failures before it went on starting again are not carried over.
  b.is('active')
  b.check()
  b.check()
  b.is('activating')
  b.check()
  b.is('active')
  b.check()
  assert.equal(b.restarts(), 0)
})

test('the units: the database gets ten minutes to open; the check comes and goes with the base and is installed', () => {
  const service = read(join(debian, 'faro-server.service'))
  assert.match(service, /^TimeoutStartSec=10min$/m)
  assert.match(service, /^Wants=faro-server-health\.timer$/m)
  assert.match(service, /^Restart=on-failure$/m)
  const timer = read(join(debian, 'faro-server-health.timer'))
  assert.match(timer, /^PartOf=faro-server\.service$/m)
  assert.match(timer, /^OnUnitActiveSec=1min$/m)
  assert.doesNotMatch(timer, /^\[Install\]/m, 'never enabled on its own: only while the base runs')
  const check = read(join(debian, 'faro-server-health.service'))
  assert.match(check, /^Type=oneshot$/m)
  assert.match(check, /^ExecStart=\/usr\/lib\/faro-server\/faro-server-health$/m)
  const build = read(join(debian, 'build.sh'))
  assert.match(build, /faro-server-health\.service \/packaging\/faro-server-health\.timer "\$root\/usr\/lib\/systemd\/user\/"/)
  assert.match(build, /install -Dm 0755 \/packaging\/faro-server-health "\$root\/usr\/lib\/faro-server\/faro-server-health"/)
  const context = read(fileURLToPath(new URL('../../.dockerignore', import.meta.url)))
  for (const name of ['faro-server-health', 'faro-server-health.service', 'faro-server-health.timer']) assert.ok(context.split('\n').includes(`!server/deploy/debian/${name}`), `${name} reaches the package build`)
})
