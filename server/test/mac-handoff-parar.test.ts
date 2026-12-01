import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MacEngine, setMacEngine, computerTools, nativeHandoffOwner } from '../src/tools/computer.ts'

// Stopping a mac_handoff that waits for her must end the handoff in the helper, also with Acceso protegido installed
// (there the run's own scope is already closed when the stop arrives).
class FakeEngine extends MacEngine {
  calls: { cmd: string; args: any }[] = []
  constructor(installed: boolean) {
    super(() => undefined, () => ({}), [])
    this.info = { protectedAccess: { installed, endpoint: { path: '/tmp/x/socket', challenge: 'c', pid: process.pid } } } as any
  }
  override refreshProtectedInstallation() { return true }
  override follow(mode: any) { this.mode = mode }
  override async configure() {}
  override call<T = any>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ cmd, args })
    return Promise.resolve({ ok: true } as any)
  }
  override cancel() {}
}

const handoff = computerTools.find((t: any) => t.name === 'mac_handoff')!

for (const installed of [false, true]) {
  test(`stopping mac_handoff while she has the Mac ends the handoff (protected access installed: ${installed})`, async () => {
    const e = new FakeEngine(installed)
    setMacEngine(e)
    try {
      const controller = new AbortController()
      const notices: any[] = []
      const conv = `cnv_parar_${installed}`
      const ctx: any = {
        app: { db: { setting: (_k: string, f: unknown) => f }, runtime: { stop() {}, isRunning: () => true }, activity: { add() {} }, notifications: { send(n: any) { notices.push(n) } }, bridge: { async call() { return { ok: true } } }, options: {} },
        agent: { id: 'agt_a', name: 'a' },
        conversationId: conv,
        runId: `run_${installed}`,
        signal: controller.signal,
        tainted: false,
      }
      const p = (handoff as any).run({ reason: 'escribe el código' }, ctx).catch((err: Error) => err)
      await new Promise((r) => setTimeout(r, 50))
      const owner = e.calls.find((c) => c.cmd === 'handoff')?.args.handoffId
      controller.abort()
      await p
      assert.ok(owner)
      assert.equal(notices[0]?.thread, `computer:${conv}`, 'a Mac handoff is grouped separately from browser notices')
      assert.equal(notices[0]?.conversationId, conv, 'the phone opens the waiting handoff card in its conversation')
      assert.equal(e.calls.some((c) => c.cmd === 'live_take' || c.cmd === 'live_input'), false, 'the agent pause does not claim the phone has control or send input')
      const end = e.calls.find((c) => c.cmd === 'handoff_end')
      assert.ok(end, 'handoff_end llegó al ayudante')
      assert.equal(end!.args.handoffId, owner)
      assert.equal(end!.args._protected, undefined, 'sin ámbito de la tarea parada')
      assert.equal(nativeHandoffOwner(conv), undefined)
    } finally {
      setMacEngine(undefined)
    }
  })
}
