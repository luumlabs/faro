import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Audit 3 (B002, B014): the box a community connector gets (the profile Faro builds when it starts one).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')

test('B002 and B014: a community connector Faro starts gets the third-party box, Faro\'s own bundled connector does not', { skip: process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec') ? 'sandbox-exec no está disponible aquí' : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-conector-'))
  const app = new App({ dataDir: dir })
  try {
    const spawn = (cfg: Record<string, unknown>, own: boolean) => (app.mcp as any).stdioSpawn({ id: 'mcp_x', name: 'x', args: [], ...cfg }, { command: '/bin/echo', args: [] }, {}, own) as { args: string[] }
    const profile = (s: { args: string[] }) => s.args[s.args.indexOf('-p') + 1]!
    const third = profile(spawn({ command: 'npx' }, false))
    assert.match(third, /\.npmrc/)
    assert.match(third, /\.zshrc/)
    assert.ok(third.includes(join(dir, 'runtimes', 'subidas')), 'the copies of what was uploaded to a page are closed to it')
    const own = profile(spawn({ command: 'faro:proton' }, true))
    assert.doesNotMatch(own, /\.npmrc|\.zshrc|subidas/)
  } finally {
    app.skills.stop()
    app.backups.stop()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
