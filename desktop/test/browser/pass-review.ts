/** Independent product/privacy regressions. Only fresh temporary profiles and fictional page/storage data. */
import { app, BrowserWindow, session } from 'electron'
import assert from 'node:assert/strict'
import { createServer } from 'node:https'
import { lookup } from 'node:dns/promises'
import { bridgeCertificate } from '../../../server/test/support/bridge-certificate'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentBrowser, useTestNetwork } from '../../src/agent-browser'

const dir = process.argv[2]!, desktop = process.argv[3]!
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
app.setPath('userData', join(dir, 'profile')); (app as typeof app & { setAppPath(path: string): void }).setAppPath(desktop)
app.dock?.hide(); app.on('window-all-closed', () => undefined)
const fakeHosts = new Set(['fixture.faro.test', 'pass.proton.me', 'account.proton.me'])
useTestNetwork({ resolve: async host => fakeHosts.has(host) ? ['198.51.100.23'] : (await lookup(host, { all: true })).map(r => r.address), reach: ip => ip === '198.51.100.23' ? '127.0.0.1' : ip })
const results: { name: string; ok: boolean; error?: string; observation?: unknown }[] = []
let browser: AgentBrowser | undefined
process.on('uncaughtException', error => exit(1, error))
process.on('unhandledRejection', error => exit(1, error))
const server = createServer(bridgeCertificate(), (req, res) => {
  res.setHeader('content-type', 'text/html')
  res.end(`<title>Fictional Pass surface</title><p>${req.headers.cookie?.includes('faro_review=fictional') ? 'FICTIONAL_PRIVATE_VAULT_MARKER' : 'Fictional sign-in'}</p>`)
})
function exit(code: number, error?: unknown) {
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ results, error: error instanceof Error ? error.stack : error }, null, 2))
  browser?.stop(); server.close(); for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy()
  app.exit(code)
}
setTimeout(() => exit(2, 'timeout'), 60000).unref()
async function check(name: string, work: () => Promise<unknown>) {
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ results, running: name }, null, 2))
  try { results.push({ name, ok: true, observation: await work() }) }
  catch (e) { results.push({ name, ok: false, error: e instanceof Error ? e.stack : String(e) }) }
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ results }, null, 2))
}
async function main() {
  await app.whenReady()
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  browser = new AgentBrowser('http://127.0.0.1:1', 'fixture', () => false)
  const b = browser as any
  const agentId = 'pass_review'
  const call = (op: string, p: any = {}) => b.handle(op, { sessionKey: 'review', agentId, legacy: false, ...p })
  const partition = 'persist:agent-pass_review'
  // Only this fresh profile trusts the repository's fictional TLS fixture; all fake hosts resolve to loopback above.
  session.fromPartition(partition).setCertificateVerifyProc((request, callback) => callback(fakeHosts.has(request.hostname) ? 0 : -3))
  const pass = () => b.passes.get(partition)
  const storage = async (expression: string) => {
    await sleep(500)
    return pass().window.webContents.executeJavaScript(expression)
  }
  const restart = process.argv[4]
  if (restart) {
    await check(`restart: ${restart}`, async () => {
      if (restart === 'erase') await call('forget') // New process: no PassExtension exists in this AgentBrowser.
      await call('pass_open', { remote: true })
      if (restart === 'seed') await storage(`Object.getOwnPropertyDescriptor(chrome,'storage').value.local.set({faroReviewMarker:'fictional'})`)
      const marker = await storage(`(async()=> (await Object.getOwnPropertyDescriptor(chrome,'storage').value.local.get('faroReviewMarker')).faroReviewMarker)()`)
      assert.equal(marker, restart === 'erase' ? undefined : 'fictional')
      await call('pass_close')
    })
    exit(results.every(r => r.ok) ? 0 : 1)
    return
  }
  await call('pass_open', { remote: true })
  await check('show browser targets the selected private Pass window rather than its blank holder', async () => {
    const holder = b.sessions.get('review').win
    const vault = pass().window
    const remote = pass().remote
    const shown: string[] = []
    const originals = [holder, vault].map(win => ({ win, show: win.show, focus: win.focus }))
    // Observe the request without showing or focusing any real GUI window during the test.
    holder.show = () => { shown.push('holder') }; holder.focus = () => undefined
    vault.show = () => { shown.push('pass') }; vault.focus = () => undefined
    try {
      b.show('review')
      assert.deepEqual(shown, ['pass'])
    } finally { pass().remote = remote; for (const { win, show, focus } of originals) { win.show = show; win.focus = focus } }
  })
  await storage(`Object.getOwnPropertyDescriptor(chrome,'storage').value.local.set({faroReviewMarker:'fictional'})`)
  assert.equal(await storage(`(async()=> (await Object.getOwnPropertyDescriptor(chrome,'storage').value.local.get('faroReviewMarker')).faroReviewMarker)()`), 'fictional')
  await call('pass_close')
  await check('forget while extension is closed removes chrome.storage.local before later reopening', async () => {
    await call('forget')
    await call('pass_open', { remote: true })
    const marker = await storage(`(async()=> (await Object.getOwnPropertyDescriptor(chrome,'storage').value.local.get('faroReviewMarker')).faroReviewMarker)()`)
    assert.equal(marker, undefined, 'Borrar todo su navegador must also erase a previously unloaded extension')
  })
  const passURL = `https://pass.proton.me:${port}/`
  const ordinaryURL = `https://fixture.faro.test:${port}/`
  await check('closing clears Proton SSO cookies while preserving an ordinary site session', async () => {
    await session.fromPartition(partition).cookies.set({ url: passURL, name: 'faro_review', value: 'fictional', secure: true })
    await session.fromPartition(partition).cookies.set({ url: ordinaryURL, name: 'faro_review', value: 'fictional', secure: true })
    await call('pass_close')
    assert.equal((await session.fromPartition(partition).cookies.get({ url: passURL })).some(c => c.name === 'faro_review'), false)
    assert.equal((await session.fromPartition(partition).cookies.get({ url: ordinaryURL })).some(c => c.name === 'faro_review'), true)
  })
  await call('pass_close')
  await check('ordinary site remains readable through the same isolated TLS fixture', async () => {
    await call('open', { url: ordinaryURL })
    assert.match(JSON.stringify(await call('snapshot', { full: true })), /FICTIONAL_PRIVATE_VAULT_MARKER/)
  })
  await check('after returning profile, a model cannot read a preserved Proton vault web session', async () => {
    const url = passURL
    await session.fromPartition(partition).cookies.set({ url, name: 'faro_review', value: 'fictional', secure: true })
    let blocked: unknown
    let failedLoad = ''
    const wc = b.sessions.get('review').win.webContents
    const onFailed = (_event: unknown, _code: number, description: string) => { failedLoad = description }
    wc.on('did-fail-load', onFailed)
    try {
      await call('open', { url })
      const read = await call('snapshot', { full: true })
      assert.doesNotMatch(JSON.stringify(read), /FICTIONAL_PRIVATE_VAULT_MARKER/, 'Pass web UI remains a private human surface after the extension is unloaded')
    } catch (e) {
      if (e instanceof assert.AssertionError) throw e
      blocked = e instanceof Error ? e.message : String(e)
      assert.ok(failedLoad === 'ERR_BLOCKED_BY_CLIENT' || /Proton Pass|superficie privada|private surface/.test(String(blocked)), 'A fixture/TLS failure must not count as a privacy pass')
    } finally { wc.removeListener('did-fail-load', onFailed) }
    return { blocked }
  })
  await check('a failed extension opening returns the profile to a usable state', async () => {
    await call('pass_close')
    const extensions = session.fromPartition(partition).extensions
    const original = extensions.loadExtension
    extensions.loadExtension = async () => { throw new Error('fictional opening failure') }
    try { await assert.rejects(call('pass_open', { remote: true })) }
    finally { extensions.loadExtension = original }
    const status = await call('pass_status')
    assert.equal(status.active, false)
    assert.equal(status.busy, false)
    await call('open', { url: ordinaryURL })
    assert.match(JSON.stringify(await call('snapshot', { full: true })), /FICTIONAL_PRIVATE_VAULT_MARKER/)
  })
  await check('an old handback cannot unlock a newly opened private profile during SSO cleanup', async () => {
    await call('pass_open', { remote: true })
    const cookies = session.fromPartition(partition).cookies
    const original = cookies.get
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    let first = true
    cookies.get = (filter) => {
      if (!first) return original.call(cookies, filter)
      first = false; enter()
      return held.then(() => original.call(cookies, filter))
    }
    const closing = call('handback')
    try {
      await entered
      const opening = call('pass_open', { sessionKey: 'resumed', remote: true }).then(() => ({ ok: true }), (error: Error) => ({ ok: false, error: error.message }))
      // A correct host may serialize or refuse the opening until cleanup finishes.
      await Promise.race([opening, sleep(1500)])
      release(); await closing
      const result = await opening
      if (!result.ok) await call('pass_open', { sessionKey: 'resumed', remote: true })
      assert.equal((await call('pass_status')).active, true)
      await assert.rejects(call('open', { sessionKey: 'blocked_reader', url: ordinaryURL }), /Proton Pass/)
    } finally { release(); cookies.get = original; await closing.catch(() => undefined) }
  })
  exit(results.every(r => r.ok) ? 0 : 1)
}
void main().catch(e => exit(1, e))
