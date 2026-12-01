import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseYaml } from './yaml-lite.ts'

/*
 * CI does not run while the repository is private, so a workflow that does not parse, or a job whose steps are wrong,
 * would only show on the first push after it is public. This reads .github/workflows/ci.yml with a small YAML reader
 * (yaml-lite.ts) and checks its shape, and that the agents' browser job (B071) is there and runs what
 * scripts/check-all.sh runs.
 */

const ROOT = join(import.meta.dirname, '..', '..')

test('the reader of workflow files takes what a workflow uses and refuses what a real parser would', () => {
  const doc = parseYaml('a: 1\nl:\n  - x: 1\n    y: |\n      echo "a: b"\n      # kept\n    z: [m, n]\n  - uses: q@1 # why\nb:\n  c: "d"\n') as any
  assert.deepEqual(doc, { a: '1', l: [{ x: '1', y: 'echo "a: b"\n# kept', z: ['m', 'n'] }, { uses: 'q@1' }], b: { c: 'd' } })
  assert.throws(() => parseYaml('a: 1\na: 2\n'), /repeated/)
  assert.throws(() => parseYaml('a:\n\tb: 1\n'), /tab/)
  assert.throws(() => parseYaml('a:\n    b: 1\n  c: 2\n'), /indent/)
})

const workflow = join(ROOT, '.github', 'workflows', 'ci.yml')

test('ci.yml parses, every job has a runner, a time limit and well-formed steps, and every action is pinned to a commit', (t) => {
  if (!existsSync(workflow)) return t.skip('no CI workflow here')
  const ci = parseYaml(readFileSync(workflow, 'utf8')) as any
  assert.ok(ci.on && ci.permissions && ci.jobs)
  const names = Object.keys(ci.jobs)
  assert.ok(['test', 'browser', 'linux-server', 'android'].every(name => names.includes(name)), names.join(', '))
  for (const [id, job] of Object.entries<any>(ci.jobs)) {
    if (id === 'linux-server') {
      assert.equal(job['runs-on'], '${{ matrix.runner }}')
      assert.deepEqual(job.strategy.matrix.include, [
        { runner: 'ubuntu-24.04', platform: 'linux/amd64' },
        { runner: 'ubuntu-24.04-arm', platform: 'linux/arm64' },
      ])
    } else if (id === 'android') {
      assert.equal(job['runs-on'], 'ubuntu-24.04')
      assert.ok(job.steps.some((step: { run?: string }) => step.run?.includes('build:android')))
    } else {
      assert.match(job['runs-on'], /^macos-/, `${id}: native macOS checks`)
    }
    assert.ok(Number(job['timeout-minutes']) > 0, `${id}: a time limit`)
    assert.ok(Array.isArray(job.steps) && job.steps.length > 1, `${id}: steps`)
    for (const step of job.steps) {
      assert.ok(typeof step.uses === 'string' !== (typeof step.run === 'string'), `${id}: a step is a «uses» or a «run»: ${JSON.stringify(step)}`)
      if (step.uses) assert.match(step.uses, /^[\w./-]+@[0-9a-f]{40}$/, `${id}: ${step.uses} is not pinned to a commit`)
    }
  }
})

test('the agents\' browser runs in CI on the macOS runner, installed and started the way the unit tests are (B071)', (t) => {
  if (!existsSync(workflow)) return t.skip('no CI workflow here')
  const ci = parseYaml(readFileSync(workflow, 'utf8')) as any
  const job = ci.jobs.browser
  assert.ok(job, 'a job for it')
  assert.equal(job['runs-on'], ci.jobs.test['runs-on'])
  // While the repository is private it runs only by hand, like the rest.
  assert.equal(job.if, ci.jobs.test.if)
  const runs = job.steps.filter((s: any) => s.run).map((s: any) => s.run.trim())
  assert.deepEqual(runs, ['npm ci', 'npm run test:browser -w desktop'])
  // The same Node as the other job (.nvmrc) and the same cache.
  const node = (j: any) => j.steps.find((s: any) => /actions\/setup-node@/.test(s.uses ?? ''))
  assert.deepEqual(node(job), node(ci.jobs.test))
  // check-all.sh runs the same command: one script, run by both.
  assert.ok(readFileSync(join(ROOT, 'scripts', 'check-all.sh'), 'utf8').includes('npm run test:browser -w desktop'))
})
