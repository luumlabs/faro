import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli/faro-research.ts', import.meta.url))
const lingeringProvider = 'data:text/javascript,setInterval(() => {}, 60000)'
const run = (...args: string[]) => spawnSync(process.execPath, ['--import', lingeringProvider, cli, ...args],
  { encoding: 'utf8', timeout: 5000, maxBuffer: 512 * 1024 })

test('the standalone research command flushes its result before leaving idle provider timers behind', () => {
  const result = run('web', 'sample site:example.org', '--domains', 'example.net', '--json')
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).hits, [])
  const scale = 'x'.repeat(64 * 1024)
  const invalid = run('web', 'sample', '--scale', scale)
  assert.equal(invalid.status, 2, invalid.error?.message ?? invalid.stderr)
  assert.ok(invalid.stderr.includes(scale))
  assert.ok(invalid.stderr.trimEnd().endsWith(')'))
})

test('the research CLI reports incomplete repeated query options before contacting any providers', () => {
  for (const args of [['--query'], ['--query='], Array(6).fill('--query=second topic')]) {
    const result = run('web', 'first topic', ...args)
    assert.equal(result.status, 2, result.error?.message ?? result.stderr)
    assert.match(result.stderr, /--query seguido de texto/)
  }
})
