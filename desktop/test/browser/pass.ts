import { app, BrowserWindow, session } from 'electron'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { lookup } from 'node:dns/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentBrowser, useTestNetwork } from '../../src/agent-browser'
import { PASS_ID } from '../../src/pass-extension'

const dir = process.argv[2]!, desktop = process.argv[3]!
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
app.setPath('userData', join(dir, 'profile')); (app as typeof app & { setAppPath(path: string): void }).setAppPath(desktop)
app.dock?.hide(); app.on('window-all-closed', () => undefined)
useTestNetwork({ resolve: async host => host === 'fixture.faro.test' ? ['198.51.100.22'] : (await lookup(host, { all: true })).map(r => r.address), reach: ip => ip === '198.51.100.22' ? '127.0.0.1' : ip })
const results: string[] = []
let browser: AgentBrowser | undefined
const server = createServer((_req, res) => res.end('<title>Faro fixture</title><label>Fictional user<input name="username"></label><label>Fictional password<input type="password"></label><button>Fixture only</button>'))
const exit = (code: number, error?: unknown) => {
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ results, error: error instanceof Error ? error.stack : error }, null, 2))
  browser?.stop(); server.close(); for (const w of BrowserWindow.getAllWindows()) w.destroy()
  app.exit(code)
}
setTimeout(() => exit(2, 'timeout'), 90000).unref()
async function main() {
  await app.whenReady()
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const url = `http://fixture.faro.test:${(server.address() as any).port}/`
  browser = new AgentBrowser('http://127.0.0.1:1', 'fixture', () => false)
  const b = browser as any
  const call = (op: string, p: any = {}) => b.handle(op, { sessionKey: 'first', agentId: 'pass_fixture', legacy: false, ...p })
  await call('open', { url }); await call('open', { url, sessionKey: 'second' })
  await call('open', { url, sessionKey: 'other', agentId: 'unrelated' })
  const pending = call('snapshot', { full: true })
  const rejectedPending = assert.rejects(pending)
  const opened = await call('pass_open', { remote: true })
  await rejectedPending
  assert.equal(opened.active, true); assert.equal(opened.tabs.length, 1)
  for (const key of ['first', 'second']) for (const op of ['snapshot', 'screenshot', 'location', 'open', 'text', 'key', 'fill']) await assert.rejects(call(op, { sessionKey: key, url, key: 'Enter' }), /Proton Pass/)
  assert.match((await call('snapshot', { sessionKey: 'other', agentId: 'unrelated', full: true })).title, /fixture/)
  results.push('whole profile and in-flight read isolated; another profile remains usable')
  const pass = b.passes.get('persist:agent-pass_fixture')
  await sleep(2500)
  let popup = pass.window.webContents
  const welcome = await popup.executeJavaScript('document.body.innerText')
  assert.match(welcome, /Sign in|Iniciar/i)
  writeFileSync(join(dir, 'welcome.png'), (await popup.capturePage()).toPNG())
  const marker = await popup.executeJavaScript(`(async () => { const s = Object.getOwnPropertyDescriptor(chrome,'storage').value; await s.local.set({faroFixtureMarker:'fictional-only'}); return !!(await s.local.get('faroFixtureMarker')).faroFixtureMarker })()`)
  assert.equal(marker, true)
  const optional = await popup.executeJavaScript(`(async () => { const p = Object.getOwnPropertyDescriptor(chrome, 'permissions').value; return p.request({permissions:['clipboardRead']}) })()`)
  assert.equal(optional, false)
  const privateScope = { private: true, surfaceId: pass.surfaceId }
  assert.equal(b.matchesSurface('first', {}), false)
  assert.equal(b.matchesSurface('first', privateScope), true)
  pass.select(pass.window.webContents.id)
  assert.equal(b.matchesSurface('first', privateScope), false, 'selection invalidates input carrying the previous image binding')
  results.push('official popup and chrome.storage.local work through production adapter')
  const button = await popup.executeJavaScript(`(() => { const b = [...document.querySelectorAll('button')].find(b => /^sign in/i.test(b.innerText)); const r = b.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)} })()`)
  popup.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...button}); popup.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...button})
  for (let i = 0; i < 80 && !pass.status().tabs.some((tab: any) => tab.url.startsWith('https://account.proton.me/')); i++) await sleep(100)
  assert.ok(pass.status().tabs.some((tab: any) => tab.url.startsWith('https://account.proton.me/')))
  results.push('real Sign in opens Proton Account; no credentials entered')
  await call('pass_popup'); await sleep(1000)
  await call('pass_clear')
  assert.equal(session.fromPartition('persist:agent-pass_fixture').extensions.getExtension(PASS_ID) == null, true)
  assert.equal(pass.active, false)
  assert.equal([...b.sessions.values()].filter((s: any) => s.partition === 'persist:agent-pass_fixture').length, 0)
  await call('pass_open', { remote: true }); await sleep(1500)
  popup = pass.window.webContents
  const remains = await popup.executeJavaScript(`(async () => !!(await Object.getOwnPropertyDescriptor(chrome,'storage').value.local.get('faroFixtureMarker')).faroFixtureMarker)()`)
  assert.equal(remains, false)
  results.push('clear removes extension storage; reopening cannot recover fictional marker')
  await call('handback')
  assert.equal(b.matchesSurface('first', {private:true,surfaceId:pass.surfaceId}), false, 'private input cannot fall through into a returned public profile')
  assert.equal(pass.active, false); assert.equal(session.fromPartition('persist:agent-pass_fixture').extensions.getExtension(PASS_ID) == null, true)
  await call('open', { url })
  assert.match((await call('snapshot', { full: true })).title, /fixture/)
  results.push('normal chat handback unloads extension, closes every private page, and agent can read fresh page')
  await call('pass_open', { remote: true })
  const closing = call('pass_close')
  await assert.rejects(call('snapshot'), /Proton Pass|página|control/)
  await closing
  results.push('closing transition refuses concurrent model reads')
  exit(0)
}
void main().catch(e => exit(1, e))
