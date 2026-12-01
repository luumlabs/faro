import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('runtime staging keeps the license and credits from a nested manual', () => {
  const root = mkdtempSync(join(tmpdir(), 'faro-staged-notices-'))
  try {
    const npm = join(root, 'npm')
    const server = join(root, 'server')
    const nested = join(server, 'outer', 'node_modules', 'debug')
    mkdirSync(npm)
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: 'debug', main: 'index.js' }))
    writeFileSync(join(nested, 'LICENSE'), 'Original license\n')
    writeFileSync(join(nested, 'index.js'), 'module.exports = 1\n')
    writeFileSync(join(nested, 'README.md'), '# Manual\n## Authors\nExample contributor\n## Usage\nRead this example\n## License\nOriginal terms\n')
    const script = fileURLToPath(new URL('../scripts/stage-npm.py', import.meta.url))
    const run = () => spawnSync('python3', [script, npm, server], { encoding: 'utf8' })
    const first = run()
    assert.equal(first.status, 0, first.stderr)
    assert.equal(existsSync(join(nested, 'README.md')), false)
    const notice = readFileSync(join(nested, 'NOTICE-documentation.txt'), 'utf8')
    assert.match(notice, /Example contributor/)
    assert.match(notice, /Original terms/)
    assert.doesNotMatch(notice, /Read this example/)
    assert.equal(readFileSync(join(nested, 'LICENSE'), 'utf8'), 'Original license\n')
    assert.equal(readFileSync(join(nested, 'index.js'), 'utf8'), 'module.exports = 1\n')
    assert.equal(run().status, 0)
    assert.equal(readFileSync(join(nested, 'NOTICE-documentation.txt'), 'utf8'), notice)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
