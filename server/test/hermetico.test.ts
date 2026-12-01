import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const runner = fileURLToPath(new URL('./hermetico.mjs', import.meta.url))

function run(source: string, suffix = 'mjs') {
  const dir = mkdtempSync(join(tmpdir(), 'faro-runner-test-'))
  try {
    const file = join(dir, `fixture.test.${suffix}`)
    writeFileSync(file, source)
    const result = spawnSync(process.execPath, [runner, '--test-reporter=spec', file], { encoding: 'utf8', timeout: 10_000 })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return { status: result.status, output: result.stdout + result.stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('an unfinished test module cannot pass just because its early tests passed', () => {
  const result = run(`import { test } from 'node:test'
test('early test', () => {})
await new Promise(() => {})
test('late test that must not be silently omitted', () => { throw new Error('late failure') })
`)
  assert.equal(result.status, 1)
  assert.match(result.output, /Test file did not finish loading/)
})

test('imports before registration preserve every test, including a late failure', () => {
  const result = run(`import { test } from 'node:test'
const assert = (await import('node:assert/strict')).default
test('first test', () => {})
test('last test', () => assert.fail('last assertion ran'))
`)
  assert.equal(result.status, 1)
  assert.match(result.output, /last assertion ran/)
  assert.doesNotMatch(result.output, /Test file did not finish loading/)
})

test('completed TypeScript files still exit with leaked handles instead of hanging the whole suite', () => {
  const result = run(`import { test } from 'node:test'
const value: number = 1
test('resource left open', () => { setInterval(() => value, 1_000) })
`, 'ts')
  assert.equal(result.status, 0, result.output)
  assert.match(result.output, /pass 1/)
})
