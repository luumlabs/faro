import type WebSocket from 'ws'
import { AVAILABILITY_TTL_MS, keepAwakeMode, type AvailabilityReport, type KeepAwakeMode } from '../../shared/availability.ts'

type Blocker = { start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number; stop(id: number): void; isStarted(id: number): boolean }
type Monitor = { on(event: string, listener: () => void): unknown; removeListener(event: string, listener: () => void): unknown; isOnBatteryPower(): boolean; getSystemIdleState?(seconds: number): string }
export interface KeepAwakeOptions {
  token(): string
  ready(): boolean
  dial(path: string): Promise<WebSocket>
  blocker: Blocker
  monitor: Monitor
  retryMs?: number
  heartbeatMs?: number
  now?: () => number
}

/** Holds only Faro's own assertion. A locked display keeps its ordinary macOS behaviour. */
export class KeepAwakeController {
  private options: KeepAwakeOptions
  private ws?: WebSocket
  private retry?: ReturnType<typeof setTimeout>
  private pulse?: ReturnType<typeof setInterval>
  private generation = 0
  private stopped = true
  private authenticated = false
  private lastHeard = 0
  private running = new Set<string>()
  private mode: KeepAwakeMode = 'working'
  private keepDisplayAwake = false
  private blocker?: number
  private displayBlocker?: number
  private locked: boolean | null = null
  private suspended = false
  private failed = false
  private listeners: [string, () => void][] = []

  constructor(options: KeepAwakeOptions) { this.options = options }
  private now() { return this.options.now?.() ?? Date.now() }
  get holding() { return this.blocker !== undefined && this.options.blocker.isStarted(this.blocker) }
  get displayHolding() { return this.displayBlocker !== undefined && this.options.blocker.isStarted(this.displayBlocker) }

  private readLock() {
    try {
      const state = this.options.monitor.getSystemIdleState?.(1)
      this.locked = state === 'locked' ? true : state === 'active' || state === 'idle' ? false : null
    } catch { this.locked = null }
  }

  start() {
    if (!this.stopped) return
    this.stopped = false
    this.readLock()
    this.listeners = [
      ['suspend', () => { this.suspended = true; this.apply(); this.report() }],
      ['resume', () => { this.suspended = false; this.readLock(); this.apply(); this.report(); this.send({ type: 'ping' }) }],
      ['lock-screen', () => { this.locked = true; this.apply(); this.report() }],
      ['unlock-screen', () => { this.locked = false; this.apply(); this.report() }],
      ['on-ac', () => this.report()], ['on-battery', () => this.report()],
    ]
    for (const [event, listener] of this.listeners) this.options.monitor.on(event, listener)
    this.pulse = setInterval(() => {
      if (this.ws && this.now() - this.lastHeard >= AVAILABILITY_TTL_MS) { this.disconnect(this.ws); return }
      this.readLock()
      this.apply(); this.report(); this.send({ type: 'ping' })
    }, this.options.heartbeatMs ?? 10_000)
    this.pulse.unref?.()
    void this.connect()
  }

  private async connect() {
    if (this.stopped) return
    const generation = ++this.generation
    const ws = this.options.ready() ? await this.options.dial('/api/events').catch(() => undefined) : undefined
    if (this.stopped || generation !== this.generation) {
      // ws emits an error when a still-connecting socket is terminated. It has no listeners yet here.
      ws?.on('error', () => undefined)
      return ws?.terminate()
    }
    if (!ws) return this.schedule()
    this.ws = ws
    this.authenticated = false
    this.lastHeard = this.now()
    const current = () => !this.stopped && generation === this.generation && this.ws === ws
    const auth = () => { if (current()) this.send({ type: 'auth', token: this.options.token() }) }
    ws.on('open', auth)
    ws.on('message', raw => {
      if (!current()) return
      let msg: any
      try { msg = JSON.parse(String(raw)) } catch { return }
      this.lastHeard = this.now()
      if (msg?.type === 'ready' && Array.isArray(msg.running)) {
        this.authenticated = true
        this.mode = keepAwakeMode(msg.keepAwake)
        this.keepDisplayAwake = this.mode === 'always' && msg.keepDisplayAwake === true
        this.running = new Set(msg.running.filter((id: unknown): id is string => typeof id === 'string'))
      } else if (!this.authenticated) return
      else if (msg?.type === 'power.config') {
        this.mode = keepAwakeMode(msg.keepAwake)
        this.keepDisplayAwake = this.mode === 'always' && msg.keepDisplayAwake === true
      }
      else if (msg?.type === 'run.started' && typeof msg.conversationId === 'string') this.running.add(msg.conversationId)
      else if (msg?.type === 'run.finished' && typeof msg.conversationId === 'string') this.running.delete(msg.conversationId)
      else return
      this.apply(); this.report()
    })
    ws.on('close', () => { if (current()) this.disconnect(ws) })
    ws.on('error', () => { if (current()) this.disconnect(ws) })
    if (ws.readyState === 1) auth()
  }

  private schedule() {
    if (this.stopped || this.retry) return
    this.retry = setTimeout(() => { this.retry = undefined; void this.connect() }, this.options.retryMs ?? 2000)
    this.retry.unref?.()
  }

  private disconnect(ws: WebSocket) {
    if (this.ws !== ws) return
    this.ws = undefined
    this.generation++
    this.authenticated = false
    this.running.clear()
    this.apply() // Preserve the last authenticated persistent preference across server restarts.
    ws.terminate()
    this.schedule()
  }

  private send(value: unknown) {
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return
    try { ws.send(JSON.stringify(value), error => { if (error && this.ws === ws) this.disconnect(ws) }) }
    catch { this.disconnect(ws) }
  }

  private apply() {
    const want = !this.stopped && (this.mode !== 'working' || this.running.size > 0)
    // Never wake/unlock an already locked session or fight a deliberate lock or sleep.
    const wantDisplay = want && this.keepDisplayAwake && this.locked === false && !this.suspended
    this.failed = false
    const reconcile = (id: number | undefined, wanted: boolean, type: 'prevent-app-suspension' | 'prevent-display-sleep') => {
      try {
        if (id !== undefined && !this.options.blocker.isStarted(id)) id = undefined
        if (wanted && id === undefined) id = this.options.blocker.start(type)
        else if (!wanted && id !== undefined) { this.options.blocker.stop(id); id = undefined }
        if (wanted && (id === undefined || !this.options.blocker.isStarted(id))) this.failed = true
      } catch { this.failed = true }
      return id
    }
    // One failed assertion must not prevent releasing the other on lock, suspend or stop.
    this.blocker = reconcile(this.blocker, want, 'prevent-app-suspension')
    this.displayBlocker = reconcile(this.displayBlocker, wantDisplay, 'prevent-display-sleep')
  }

  private report() {
    if (!this.authenticated || this.stopped) return
    let holding = false, displayHolding = false, onBattery: boolean | null = null
    try { holding = this.holding; displayHolding = this.displayHolding; onBattery = this.options.monitor.isOnBatteryPower() } catch { this.failed = true }
    const report: AvailabilityReport = { mode: this.mode, keepDisplayAwake: this.keepDisplayAwake, holding, displayHolding, locked: this.locked, suspended: this.suspended, onBattery, error: this.failed }
    this.send({ type: 'power.report', ...report })
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    this.generation++
    if (this.retry) clearTimeout(this.retry)
    if (this.pulse) clearInterval(this.pulse)
    this.retry = this.pulse = undefined
    for (const [event, listener] of this.listeners) this.options.monitor.removeListener(event, listener)
    this.listeners = []
    this.running.clear(); this.apply()
    this.authenticated = false
    const ws = this.ws; this.ws = undefined
    ws?.terminate()
  }
}
