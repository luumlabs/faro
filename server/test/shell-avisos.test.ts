import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * What the iPhone's lock screen says of a terminal approval (services/push.ts approvalLockText). The terminal's tools
 * share a category, and a stop is not «run a command»: the words follow the tool that asked, as the app's own notice does.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { approvalLockText } = await import('../src/services/push.ts')
const { language, setLanguage } = await import('../src/i18n/index.ts')

const dir = mkdtempSync(join(tmpdir(), 'faro-shell-avisos-'))
const app = new App({ dataDir: dir, realMac: false })
const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' })
after(async () => {
  await app.stop().catch(() => undefined)
  rmSync(dir, { recursive: true, force: true })
})

test('the lock screen of a terminal approval says whether it runs, stops or lists, in both languages', () => {
  // Real approvals: this object is what the push and the Mac both receive, with the tool that asked.
  const ask = (tool: string) => app.approvals.ask({ agentId: agent.id, conversationId: null, tainted: false, timeoutMs: 60_000, action: { tool, category: 'shell', tier: 2, title: 'a command', details: {} } } as any).approval
  const asked = [ask('shell_run'), ask('shell_stop'), ask('shell_processes')]
  const bodies = () => asked.map((a) => approvalLockText(a, 'Faro').body)
  const before = language().choice
  try {
    setLanguage('es')
    assert.deepEqual(bodies(), ['Ejecutar un comando en tu Mac', 'Detener un comando de tu Mac', 'Ver los comandos que dejaste en marcha en tu Mac'])
    setLanguage('en')
    assert.deepEqual(bodies(), ['Run a command on your Mac', 'Stop a command on your Mac', 'See the commands you left running on your Mac'])
    // An approval that does not name its tool keeps the general words.
    assert.equal(approvalLockText({ category: 'shell', tier: 2, action: {} } as any, 'Faro').body, 'Run a command on your Mac')
    // And a stop that asks for Face ID says so after what it stops.
    assert.equal(approvalLockText({ ...asked[1]!, tier: 3 }, 'Faro').body, 'Stop a command on your Mac · with Face ID')
  } finally {
    setLanguage(before)
    for (const a of asked) app.approvals.decide(a.id, 'deny', 'desktop' as any)
  }
})
