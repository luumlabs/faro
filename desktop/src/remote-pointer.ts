import { randomUUID } from 'node:crypto'
import type { WebContents, WebFrameMain } from 'electron'
import { CANCEL_SCREEN_POINT } from './remote-pointer-protocol'

const CHANNEL = 'faro:remote-pointer'
const TIMEOUT = 1000
type BoundFrame = { frame: WebFrameMain; documentId: string; processId: number; frameToken: string }
type Reply = { op: string; token: string; documentId: string; pressed?: boolean }
type NativeInput = Parameters<WebContents['sendInputEvent']>[0]
type NativeTerminal = { send: (event: NativeInput) => Promise<unknown>; coordinates: 'client' }

/** One native mouse press, one original preload document, and an acknowledged terminal. */
export class RemotePointer {
  private readonly token = randomUUID()
  private frames: BoundFrame[] = []
  private preparedFrames: WebFrameMain[] = []
  private target?: BoundFrame
  private requests = new Set<{ frame: WebFrameMain; op: string; resolve: (reply: Reply) => void }>()
  private pressWaiters = new Set<() => void>()
  private finishCallbacks = new Set<() => void>()
  private closed = false
  private sendingDown = false
  private foreignDown = false
  private nativeOwned = false
  private physicalRelease = false
  private normalReleased = false
  private dispatchedPress = false
  private preemptTerminal?: () => void
  private cancellation?: Promise<void>

  private constructor(private wc: WebContents, private terminal?: NativeTerminal) {
    wc.ipc.on(CHANNEL, this.receive)
    wc.on('before-mouse-event', this.beforeMouse)
    wc.on('did-frame-navigate', this.navigated)
  }

  static async prepare(wc: WebContents, expected: { screenX: number; screenY: number }, selected?: { frame: WebFrameMain; documentId?: string }, terminal?: NativeTerminal) {
    const pointer = new RemotePointer(wc, terminal)
    try {
      const frames = selected ? [selected.frame] : wc.mainFrame.framesInSubtree
      if (!frames.length || frames.length > 64) throw new Error('remote_pointer_guard_unavailable')
      pointer.preparedFrames = frames
      await Promise.all(frames.map(async frame => {
        const reply = await pointer.request(frame, 'prepare', 'prepared', selected?.documentId, expected, terminal?.coordinates === 'client')
        pointer.frames.push({ frame, documentId: reply.documentId, processId: frame.processId, frameToken: frame.frameToken })
      }))
      return pointer
    } catch (error) { pointer.abandon(); throw error }
  }

  private navigated = (_event: Electron.Event, _url: string, _code: number, _status: string, main: boolean, processId: number, routingId: number) => {
    const replaced = main || this.preparedFrames.some(frame => { try { return frame.detached || (frame.processId === processId && frame.routingId === routingId) } catch { return true } })
    if (replaced) { this.nativeOwned = false; this.foreignDown = true }
  }

  /** Electron emits this synchronously before forwarding input to Chromium, including sendInputEvent. */
  private beforeMouse = (event: Electron.Event, mouse: Electron.MouseInputEvent) => {
    if (mouse.button !== 'left') return
    const terminal = mouse.type === 'mouseUp' && ((mouse.globalX === CANCEL_SCREEN_POINT && mouse.globalY === CANCEL_SCREEN_POINT) || (this.terminal?.coordinates === 'client' && mouse.x === CANCEL_SCREEN_POINT && mouse.y === CANCEL_SCREEN_POINT))
    if (terminal) {
      if (!this.nativeOwned) { event.preventDefault(); this.preemptTerminal?.() }
      else this.nativeOwned = false
      return
    }
    if (mouse.type === 'mouseDown') {
      if (this.sendingDown) this.nativeOwned = true
      else { this.nativeOwned = false; this.foreignDown = true }
    } else if (mouse.type === 'mouseUp') {
      if (this.nativeOwned) this.physicalRelease = true
      this.nativeOwned = false
    }
  }

  /** A physical press during preparation wins; no remote down replaces it. */
  down(events: NativeInput[]) {
    if (this.closed || this.foreignDown) return false
    this.sendingDown = true
    try { for (const event of events) this.wc.sendInputEvent(event) }
    finally { this.sendingDown = false }
    return true
  }

  /** One-shot click only. A throwing native Up does not prove release reached Chromium. */
  click(events: NativeInput[]) {
    if (this.closed || this.foreignDown) return false
    let last: NativeInput | undefined
    try { for (const event of events) {
      if (this.foreignDown) throw new Error('remote_pointer_preempted')
      last = event; this.sendingDown = event.type === 'mouseDown'
      if (this.sendingDown) this.dispatchedPress = true
      this.wc.sendInputEvent(event); this.sendingDown = false
    } }
    catch (error) {
      // A later physical press/navigation owns the surface. Never cancel that person's press.
      if (last?.type === 'mouseUp' && !this.foreignDown && !this.normalReleased) {
        this.nativeOwned = true; this.physicalRelease = false
      }
      throw error
    } finally { this.sendingDown = false }
    return true
  }

  /** Delivery observation cannot attribute a click after a new physical press or navigation. */
  preempted() { return this.foreignDown }

  /** A retained native route must outlive failed cancellation until the original owner actually closes. */
  whenFinished(cleanup: () => void) {
    if (this.closed) cleanup()
    else this.finishCallbacks.add(cleanup)
  }

  /** CDP calls synchronously emit before-mouse-event too; only their acknowledgements are asynchronous. */
  async clickCommands(events: NativeInput[], send: (event: NativeInput) => Promise<unknown>): Promise<boolean> {
    if (this.closed || this.foreignDown) return false
    const pending: { event: NativeInput; ack: Promise<unknown> }[] = []
    let failed: unknown, upFailed = false, last: NativeInput | undefined
    try {
      // Enqueue the pair consecutively. Never hold sendingDown across an await or another input call.
      for (const event of events) {
        if (this.foreignDown) throw new Error('remote_pointer_preempted')
        last = event; this.sendingDown = event.type === 'mouseDown'
        if (this.sendingDown) this.dispatchedPress = true
        pending.push({ event, ack: send(event) }); this.sendingDown = false
      }
    } catch (error) { failed = error; upFailed = last?.type === 'mouseUp' }
    finally { this.sendingDown = false }
    const replies = await Promise.allSettled(pending.map(p => p.ack))
    for (let i = 0; i < replies.length; i++) {
      const reply = replies[i]!
      if (reply.status === 'rejected') { failed ??= reply.reason; upFailed ||= pending[i]!.event.type === 'mouseUp' }
    }
    if (failed) {
      if (upFailed && !this.foreignDown && !this.normalReleased) { this.nativeOwned = true; this.physicalRelease = false }
      throw failed
    }
    return true
  }

  private receive = (event: Electron.IpcMainEvent, reply: Reply) => {
    if (this.closed || !reply || reply.token !== this.token || typeof reply.documentId !== 'string' || reply.documentId.length > 80) return
    const frame = event.senderFrame
    if (!frame) return
    if (reply.op === 'normal-released' && this.target?.frame === frame && this.target.documentId === reply.documentId) this.normalReleased = true
    if (reply.op === 'pressed' && !this.target) {
      const bound = this.frames.find(f => f.frame === frame && f.documentId === reply.documentId)
      if (bound) { this.target = bound; for (const wake of this.pressWaiters) wake() }
    }
    for (const request of this.requests) if (request.frame === frame && (request.op === reply.op || reply.op === 'stale')) request.resolve(reply)
  }

  private request(frame: WebFrameMain, op: string, expected: string, documentId?: string, point?: { screenX: number; screenY: number }, childTerminal = false): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const request = { frame, op: expected, resolve: (reply: Reply) => { clearTimeout(timer); this.requests.delete(request); resolve(reply) } }
      const timer = setTimeout(() => { this.requests.delete(request); reject(new Error('remote_pointer_guard_ack_timeout')) }, TIMEOUT)
      this.requests.add(request)
      try { if (op) frame.send(CHANNEL, { op, token: this.token, ...(documentId ? { documentId } : {}), ...(point ? { point } : {}), ...(childTerminal ? { terminalMode: 'child-session' } : {}) }) }
      catch (error) { clearTimeout(timer); this.requests.delete(request); reject(error) }
    })
  }

  pressed(): Promise<void> {
    if (this.target) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const wake = () => { clearTimeout(timer); this.pressWaiters.delete(wake); resolve() }
      const timer = setTimeout(() => { this.pressWaiters.delete(wake); reject(new Error('remote_pointer_press_ack_timeout')) }, TIMEOUT)
      this.pressWaiters.add(wake)
    })
  }

  private alive(bound: BoundFrame) {
    try { return !this.wc.isDestroyed() && !bound.frame.detached && bound.frame.processId === bound.processId && bound.frame.frameToken === bound.frameToken }
    catch { return false }
  }

  private async retire(bound?: BoundFrame) {
    if (bound && this.alive(bound) && !this.physicalRelease) {
      const reply = await this.request(bound.frame, 'relinquish', 'released', bound.documentId)
      if (reply.op !== 'released' && !(reply.op === 'stale' && reply.documentId !== bound.documentId)) throw new Error('remote_pointer_document_changed')
    }
    await this.finish()
  }

  /** Its window no longer exists: there is no gesture left to end, and none of it can reach another page. */
  get gone(): boolean {
    return this.wc.isDestroyed()
  }

  cancel(): Promise<void> {
    if (this.cancellation) return this.cancellation
    this.cancellation = this.cancelOnce().finally(() => { this.cancellation = undefined })
    return this.cancellation
  }

  private async cancelOnce(): Promise<void> {
    if (this.closed) return
    if (this.wc.isDestroyed()) { this.abandon(); return }
    // A throwing transport may have queued Down before the renderer's acknowledgement arrives.
    // Wait once for that original press; never resend it or query a not-yet-delivered gesture as empty.
    if (this.dispatchedPress && this.nativeOwned && !this.target && !this.foreignDown) await this.pressed().catch(() => undefined)
    // Query every original document on retry too: losing a pressed ACK must not make recovery impossible.
    const active = this.frames.filter(bound => this.alive(bound))
    const replies = await Promise.all(active.map(async bound => ({ bound, reply: await this.request(bound.frame, 'cancel', 'armed', bound.documentId) })))
    const pressed = replies.filter(({ bound, reply }) => reply.op === 'armed' && reply.documentId === bound.documentId && reply.pressed)
    if (pressed.length > 1) throw new Error('remote_pointer_ambiguous_owner')
    const bound = pressed[0]?.bound
    if (bound) this.target = bound
    if (!this.nativeOwned) { await this.retire(bound); return }
    if (!bound) {
      // A destroyed/replaced document owns no current target. Never release into its successor.
      if (!active.length || replies.every(({ bound, reply }) => reply.op === 'stale' && reply.documentId !== bound.documentId)) { await this.finish(); return }
      throw new Error('remote_pointer_press_unacknowledged')
    }
    if (!this.alive(bound)) { await this.finish(); return }
    const released = this.request(bound.frame, '', 'released', bound.documentId)
    let terminalAcknowledged = false
    void released.then(reply => { terminalAcknowledged = reply.op === 'released' && reply.documentId === bound.documentId }, () => undefined)
    const preempted = new Promise<'preempted'>(resolve => { this.preemptTerminal = () => resolve('preempted') })
    try {
      const event: Electron.MouseInputEvent = { type: 'mouseUp', button: 'left', x: CANCEL_SCREEN_POINT, y: CANCEL_SCREEN_POINT, globalX: CANCEL_SCREEN_POINT, globalY: CANCEL_SCREEN_POINT, clickCount: 0 }
      if (this.terminal) await this.terminal.send(event)
      else this.wc.sendInputEvent(event)
      const result = await Promise.race([released, preempted])
      if (result === 'preempted') { void released.catch(() => undefined); await this.retire(bound); return }
      if (result.op !== 'released' || result.documentId !== bound.documentId) throw new Error('remote_pointer_release_unacknowledged')
      await this.finish()
    } catch (error) {
      // The renderer's exact terminal ACK is authoritative even if the CDP acknowledgement was lost.
      // Wait for it without another native Up; a new physical press still preempts this owner.
      if (this.terminal) {
        const actual = await Promise.race([released, preempted]).catch(() => undefined)
        if (actual === 'preempted') { await this.retire(bound); return }
        if (actual?.op === 'released' && actual.documentId === bound.documentId) { await this.finish(); return }
      }
      if (this.terminal && !terminalAcknowledged && !this.foreignDown) { this.nativeOwned = true; this.physicalRelease = false }
      void released.catch(() => undefined); throw error
    }
    finally { this.preemptTerminal = undefined }
  }

  released(): Promise<void> {
    if (this.normalReleased) return Promise.resolve()
    const bound = this.target
    if (!bound || !this.alive(bound)) return Promise.resolve()
    return this.request(bound.frame, '', 'normal-released', bound.documentId).then(reply => {
      if (reply.op !== 'normal-released' || reply.documentId !== bound.documentId) throw new Error('remote_pointer_release_document_changed')
    })
  }

  async finish() {
    if (this.closed) return
    await Promise.all(this.frames.filter(bound => this.alive(bound)).map(async bound => {
      const reply = await this.request(bound.frame, 'finish', 'finished', bound.documentId)
      if (reply.op !== 'finished' && !(reply.op === 'stale' && reply.documentId !== bound.documentId)) throw new Error('remote_pointer_finish_unacknowledged')
    }))
    this.abandon()
  }

  private abandon() {
    if (this.closed) return
    for (const frame of this.preparedFrames) { try { frame.send(CHANNEL, { op: 'finish', token: this.token }) } catch {} }
    this.closed = true
    this.wc.ipc.removeListener(CHANNEL, this.receive)
    this.wc.removeListener('before-mouse-event', this.beforeMouse)
    this.wc.removeListener('did-frame-navigate', this.navigated)
    for (const cleanup of this.finishCallbacks) { try { cleanup() } catch {} }
    this.finishCallbacks.clear()
  }
}
