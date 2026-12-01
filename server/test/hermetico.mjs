// The tests run the same on any Mac: without the Faro and helper variables of the shell that starts them (a session that
// Faro itself opened inherits its data folder, its port, its language and its helper's modes). Each test sets what it
// needs itself.
// The agents' work folder is a fresh temporary one, removed at the end: without it the box falls back to the real
// ~/Faro/Trabajo, where a test that runs a shell would leave folders next to her agents' own.
// FARO_MACCTL_IT=1 is the one exception: it opts in to the integration test of the real helper (macctl-integracion.test.ts).
// A test that never ends fails with a report (--test-timeout) and a server a failed assertion left listening does not
// keep the run alive (--test-force-exit). module-completion also rejects a child cut off before its file finished
// loading: otherwise a mid-file awaited import could silently hide every test registered after it.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const work = mkdtempSync(join(tmpdir(), 'faro-trabajo-'))
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT' && (k === 'FARO_MACCTL_IT' || !/^(FARO|MACCTL|CUA)_/.test(k)))), FARO_WORK_DIR: work, FARO_DISABLE_CLI_SEARCH: '1' }
const completion = new URL('./support/module-completion.mjs', import.meta.url).href
const r = spawnSync(process.execPath, ['--test', '--test-timeout=300000', '--test-force-exit', '--import', completion, ...process.argv.slice(2)], { stdio: 'inherit', env })
rmSync(work, { recursive: true, force: true })
process.exit(r.status ?? 1)
