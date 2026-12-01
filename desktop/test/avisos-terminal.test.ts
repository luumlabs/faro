import { test, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The Mac's own notice for a terminal approval (notifications-core.ts approvalContent). The terminal's tools share a
 * category, and a stop is not «run a command»: the words follow the tool that asked, as the app's and the iPhone's do.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../../server/src/app.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { approvalContent } = await import('../src/notifications-core.ts')

const dir = mkdtempSync(join(tmpdir(), 'faro-mac-terminal-'))
const app = new App({ dataDir: dir, realMac: false })
const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' })
after(async () => {
  await app.stop().catch(() => undefined)
  rmSync(dir, { recursive: true, force: true })
})
afterEach(() => void setLanguage('es', 'es-ES'))

test('the notice of a terminal approval says whether it runs, stops or lists, in her language', () => {
  // Real approvals: this object is what the server sends the Mac, with the tool that asked.
  const ask = (tool: string) => app.approvals.ask({ agentId: agent.id, conversationId: null, tainted: false, timeoutMs: 60_000, action: { tool, category: 'shell', tier: 2, title: 'A command', details: {} } } as any).approval
  const asked = [ask('shell_run'), ask('shell_stop'), ask('shell_processes')]
  const bodies = () => asked.map((a) => approvalContent(a as any, 'Ada', 'Touch ID').body)
  try {
    setLanguage('es', 'es-ES')
    assert.deepEqual(bodies(), ['Ejecutar un comando en tu Mac', 'Detener un comando de tu Mac', 'Ver los comandos que dejaste en marcha en tu Mac'])
    setLanguage('en', 'en-US')
    assert.deepEqual(bodies(), ['Run a command on your Mac', 'Stop a command on your Mac', 'See the commands you left running on your Mac'])
    // An approval that does not name its tool keeps the general words.
    assert.equal(approvalContent({ category: 'shell', tier: 2, action: {} } as any, 'Ada', 'Touch ID').body, 'Run a command on your Mac')
    // And a stop that needs Touch ID says so after what it stops.
    assert.equal(approvalContent({ ...asked[1]!, tier: 3 } as any, 'Ada', 'Touch ID').body, 'Stop a command on your Mac · with Touch ID')
  } finally {
    for (const a of asked) app.approvals.decide(a.id, 'deny', 'desktop' as any)
  }
})
