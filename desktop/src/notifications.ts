import type { BrowserWindow, Notification as ElectronNotification, NotificationConstructorOptions } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type WebSocket from 'ws'
import {
  approvalContent,
  catchUp,
  decide,
  macActive,
  noticeContent,
  noticeAnswer,
  parseShown,
  permissionFrom,
  rememberShown,
  safeTap,
  tapOf,
  type Content,
  type MacSettings,
  type Notice,
  type NoticeStatus,
  type PageContext,
  type Shown,
  type Tap,
} from './notifications-core'
import { t as tx } from './i18n/index.ts'
import { readPlainFile, writeFileReplacing } from './safe-write.ts'

/*
 * Faro's notices on the Mac, decided here in the main process so they arrive whatever the window is doing: open,
 * behind other apps, on another Space, hidden in the menu bar, or with its page reloading.
 *
 *   - The main process follows the server's events itself (/api/events, like keep-awake). A notice that rang
 *     (attention.ts already applied levels and quiet hours) becomes a macOS notification unless the window is in
 *     front (its page shows its own banner) or she is looking at that very conversation.
 *   - A question's options are buttons and «Responder» a reply field: answered from here, straight to the server,
 *     without opening Faro. A click opens the right place (the conversation, Hoy, Ajustes).
 *   - Read, seen, answered or decided anywhere: the notification leaves Notification Center.
 *   - After a restart or a sleep, what rang meanwhile and was not shown here is shown once (the server records what
 *     each device showed: /api/push/claim), and clicks on older notifications still go to the right place.
 *   - Whether she is at the Mac (unlocked, in use) goes to the server, so the iPhone stays quiet while she is here.
 *   - Whether macOS lets Faro notify is read from macOS itself (native/notices, in this process: never a prompt).
 */

type LastState = { state: 'granted' | 'denied' | 'unknown'; error?: string; at?: string }

/** The parts of Electron used here (main.ts passes Electron's own; the tests a fake). */
export interface NoticeElectron {
  Notification: {
    new (options: NotificationConstructorOptions): ElectronNotification
    isSupported(): boolean
    remove?(ids: string | string[]): void
    getHistory?(): Promise<ElectronNotification[]>
  }
  powerMonitor: { on(event: string, listener: () => void): unknown; getSystemIdleTime(): number }
}

export interface MacNoticesDeps {
  electron: NoticeElectron
  /** A WebSocket to Faro's own server (ServerProcess.dial). */
  dial(path: string): Promise<WebSocket>
  call(method: string, path: string, body?: unknown): Promise<any>
  ready(): boolean
  token(): string
  window(): BrowserWindow | undefined
  /** The page listens (it shows its own banners). */
  pageReady(): boolean
  /** Brings the window forward. */
  reveal(): void
  /** A command for the page (`notification`: open where a tap goes). */
  command(name: string, arg?: unknown): void
  /** «Touch ID» or «tu contraseña del Mac». */
  proof(): string
  dataDir: string
  /** native/notices' add-on, when it is there. */
  addon?: string
  log(m: string): void
  /** The server came up or a setting changed (Ajustes › Tú › Idioma): main.ts follows the language. */
  settingsChanged?(): void
  /** Refresh the shell's badge from the base when pending items change. */
  attentionChanged?(): void
}

const ACTIVITY_EVERY_MS = 30_000
const ACTIVITY_REPEAT_MS = 60_000

export class MacNotices {
  private d: MacNoticesDeps
  private e: NoticeElectron
  /** Delivered notifications by id, kept referenced so a click still reaches its handler. */
  private delivered = new Map<string, ElectronNotification>()
  private shown: Shown[] = []
  private context?: PageContext
  private ws?: WebSocket
  private stopped = false
  private agents = new Map<string, string>()
  private lastState?: LastState
  private active?: boolean
  private activeSentAt = 0
  private activityReport = 0
  private locked = false
  private asleep = false
  private timer?: NodeJS.Timeout
  private addon?: { settings(): Promise<MacSettings> } | null
  /** The first start of this version: what the window's page already showed before is not shown again. */
  private firstRun: boolean

  constructor(deps: MacNoticesDeps) {
    this.d = deps
    this.e = deps.electron
    const kept = this.read('notices-shown.json')
    this.firstRun = kept === undefined
    this.shown = parseShown(kept ?? '[]')
  }

  // ── Files in Faro's data folder ───────────────────────────────────────────────────────────────────────

  private read(name: string): string | undefined {
    try {
      // A pipe or a link put there by something boxed reads as absent: a plain read would block the main process.
      return readPlainFile(join(this.d.dataDir, name))
    } catch {
      return undefined
    }
  }

  private write(name: string, text: string) {
    try {
      // Never through a link put in its place (safe-write.ts).
      writeFileReplacing(join(this.d.dataDir, name), text)
    } catch {}
  }

  /** The last answer macOS gave to a notification (shown, or refused): kept for when the add-on is missing. */
  private last(): LastState {
    if (this.lastState) return this.lastState
    try {
      const s = JSON.parse(this.read('notifications.json') ?? '{}')
      this.lastState = s?.state === 'granted' || s?.state === 'denied' ? { state: s.state, error: s.error, at: s.at } : { state: 'unknown' }
    } catch {
      this.lastState = { state: 'unknown' }
    }
    return this.lastState
  }

  private setLast(state: 'granted' | 'denied', error?: string) {
    if (this.last().state === state && !error) return
    this.lastState = { state, ...(error ? { error: error.slice(0, 200) } : {}), at: new Date().toISOString() }
    this.write('notifications.json', JSON.stringify(this.lastState))
    void this.reportPermission()
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────────────────────────────────

  start() {
    void this.connect()
    this.e.powerMonitor.on('lock-screen', () => this.setLocked(true))
    this.e.powerMonitor.on('unlock-screen', () => this.setLocked(false))
    this.e.powerMonitor.on('suspend', () => {
      this.asleep = true
      void this.reportActivity(true)
    })
    this.e.powerMonitor.on('resume', () => {
      this.asleep = false
      void this.reattach()
      void this.reportActivity(true)
    })
    this.timer = setInterval(() => void this.reportActivity(), ACTIVITY_EVERY_MS)
    this.timer.unref?.()
    setTimeout(() => void this.reportPermission(), 5000).unref?.()
  }

  stop() {
    this.stopped = true
    clearInterval(this.timer)
    this.ws?.terminate()
  }

  private setLocked(locked: boolean) {
    this.locked = locked
    void this.reportActivity(true)
  }

  /** She is at the Mac (unlocked and in use): the server keeps the iPhone quiet meanwhile. */
  private async reportActivity(force = false) {
    if (!this.d.ready()) return
    let idleSeconds: number | null = null
    try {
      idleSeconds = this.e.powerMonitor.getSystemIdleTime()
    } catch {}
    const active = macActive({ idleSeconds, locked: this.locked, asleep: this.asleep })
    if (!force && active === this.active && Date.now() - this.activeSentAt < ACTIVITY_REPEAT_MS) return
    this.active = active
    this.activeSentAt = Date.now()
    const report = ++this.activityReport
    await this.d.call('PUT', '/api/push/mac', { active }).catch(() => {
      // A failed withdrawal must retry at the next sample, not keep the Mac
      // active until the repeat interval. Do not invalidate a newer report.
      if (report === this.activityReport) this.active = undefined
    })
  }

  // ── The server's events ───────────────────────────────────────────────────────────────────────────────

  private async connect() {
    if (this.stopped) return
    const ws = this.d.ready() ? await this.d.dial('/api/events').catch(() => undefined) : undefined
    if (this.stopped) {
      // Terminating a socket still connecting emits an error on the next tick, before its usual listeners exist.
      ws?.on('error', () => undefined)
      return ws?.terminate()
    }
    if (!ws) {
      setTimeout(() => void this.connect(), 2000)
      return
    }
    this.ws = ws
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: this.d.token() })))
    ws.on('message', (raw) => {
      if (this.stopped) return
      let e: any
      try {
        e = JSON.parse(String(raw))
      } catch {
        return
      }
      try {
        this.onEvent(e)
      } catch (err) {
        this.d.log(`avisos: ${(err as Error).message}`)
      }
    })
    ws.on('close', () => {
      if (!this.stopped) setTimeout(() => void this.connect(), 2000)
    })
    ws.on('error', () => undefined)
  }

  private onEvent(e: any) {
    switch (e?.type) {
      case 'settings.updated':
        this.d.settingsChanged?.()
        return
      case 'ready':
        this.d.attentionChanged?.()
        void this.reattach()
        this.d.settingsChanged?.()
        void this.loadAgents()
        void this.catchUp()
        void this.reportActivity(true)
        return
      case 'agent.updated':
      case 'agent.deleted':
        void this.loadAgents()
        return
      case 'notification':
        this.d.attentionChanged?.()
        if (e.notification) this.onNotice(e.notification as Notice)
        return
      case 'approval.created':
        this.d.attentionChanged?.()
        if (e.approval) this.onApproval(e.approval)
        return
      case 'notification.read':
      case 'notification.seen':
        this.d.attentionChanged?.()
        if (e.ids === 'all') this.clearAll()
        else if (Array.isArray(e.ids)) this.clear(e.ids)
        return
      case 'approval.decided':
        this.d.attentionChanged?.()
        if (e.approval?.id) this.clear([`apr:${e.approval.id}`])
        return
      case 'ask.updated': {
        // Answered, put off, expired or withdrawn anywhere: its notification goes (its notice is read as well).
        const a = e.ask
        if (a?.id && (a.status !== 'open' || a.later)) this.clear(this.shown.filter((s) => s.tap.askId === a.id).map((s) => s.id))
        return
      }
    }
  }

  private async loadAgents() {
    try {
      const list = (await this.d.call('GET', '/api/agents')) as { id: string; name: string }[]
      this.agents = new Map(list.map((a) => [a.id, a.name]))
    } catch {}
  }

  private windowState() {
    const w = this.d.window()
    const alive = !!w && !w.isDestroyed()
    return { focused: alive && w!.isFocused(), visible: alive && w!.isVisible() && !w!.isMinimized(), pageReady: alive && this.d.pageReady(), context: this.context }
  }

  private onNotice(n: Notice) {
    const verdict = decide(n, this.windowState())
    // Shown here or by the page, or she is reading that conversation: handled on this Mac, never caught up later.
    if (verdict === 'none' && n.alert && !n.read) void this.claim([n.id], true)
    if (verdict !== 'system') return
    const content = noticeContent(n)
    const tap = tapOf(n)
    this.post(n.id, content, tap)
    void this.claim([n.id], true)
  }

  private onApproval(a: any) {
    if (typeof a?.id !== 'string' || a.status !== 'pending') return
    const notice = { alert: true, read: false, seen: false, kind: 'approval', agentId: a.agentId ?? null, conversationId: a.conversationId ?? null }
    const verdict = decide(notice, this.windowState())
    if (verdict !== 'system') return
    const id = `apr:${a.id}`
    this.post(id, approvalContent(a, this.agents.get(a.agentId) ?? 'Faro', this.d.proof()), { approvalId: a.id, target: { kind: 'today', approvalId: a.id } })
    void this.claim([id], true)
  }

  /** The server records what this Mac showed (so the app does not announce it again, nor does a restart). */
  private async claim(ids: string[], force = false): Promise<string[]> {
    try {
      const r = await this.d.call('POST', '/api/push/claim', { ids, force })
      return Array.isArray(r?.ids) ? r.ids : []
    } catch {
      return force ? ids : []
    }
  }

  /** After a restart or a sleep: what rang meanwhile and this Mac did not show, once. */
  private async catchUp() {
    let unseen: Notice[] = []
    try {
      unseen = ((await this.d.call('GET', '/api/notifications/summary')) as { unseen: Notice[] }).unseen ?? []
    } catch {
      return
    }
    const w = this.windowState()
    if ((w.focused && w.pageReady) || !unseen.length) this.clear(['faro-catch-up'])
    if (w.focused && w.pageReady) return // the page catches up with its own banner
    const fresh = unseen.filter((n) => !this.delivered.has(n.id))
    if (!fresh.length) return
    if (this.firstRun) {
      // Before this version the window's page showed them: recorded as shown here, not shown again.
      this.firstRun = false
      this.write('notices-shown.json', JSON.stringify(this.shown))
      return void (await this.claim(fresh.map((n) => n.id), true))
    }
    const mine = new Set(await this.claim(fresh.map((n) => n.id)))
    const plan = catchUp(fresh.filter((n) => mine.has(n.id)))
    if ('show' in plan) for (const n of plan.show) this.post(n.id, noticeContent(n), tapOf(n))
    else this.post('faro-catch-up', { title: plan.summary.title, body: plan.summary.body, silent: fresh.filter((n) => mine.has(n.id)).every((n) => n.level === 'passive') }, { target: { kind: 'today' } })
  }

  // ── Showing ───────────────────────────────────────────────────────────────────────────────────────────

  /** From the page (an update, «Tu respuesta va en camino», the first notice): shown as it asks. */
  show(title: string, body: string, opts: any) {
    const id = typeof opts?.id === 'string' ? opts.id.slice(0, 120) : `faro-${Date.now()}`
    const tap = safeTap(opts?.tap)
    const actions = tap.askId && Array.isArray(opts?.actions) ? opts.actions.slice(0, 5).map((t: unknown) => String(t ?? '').slice(0, 40)).filter(Boolean) : undefined
    // Preserve the IDs paired with the labels shown by this renderer, not IDs fetched after a later click.
    const rawIds = Array.isArray(opts?.tap?.askOptionIds) ? opts.tap.askOptionIds.slice(0, 5) : undefined
    const actionIds = actions?.length && rawIds?.length === actions.length && rawIds.every((v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(v)) && new Set(rawIds).size === rawIds.length ? rawIds as string[] : undefined
    const reply = tap.askId && opts?.tap?.replyPolicy !== 'choice_only' && typeof opts?.reply === 'string' ? opts.reply.slice(0, 60) : undefined
    this.post(id, { title, body, actions: actionIds ? actions : undefined, actionIds, reply }, tap)
  }

  private post(id: string, c: Content, tap: Tap) {
    if (!this.e.Notification.isSupported()) return
    this.delivered.get(id)?.close()
    const actions = tap.askId && c.actions?.length ? c.actions.map((text) => ({ type: 'button' as const, text })) : []
    const n = new this.e.Notification({
      id,
      groupId: 'faro',
      title: c.title.slice(0, 120) || 'Faro',
      body: c.body.slice(0, 300),
      silent: c.silent === true,
      ...(actions.length ? { actions, closeButtonText: tx('notices.cerrar') } : {}),
      ...(tap.askId && c.reply ? { hasReply: true, replyPlaceholder: c.reply } : {}),
    })
    this.wire(n, id, tap, c.actionIds)
    n.on('show', () => this.setLast('granted'))
    n.on('failed', (_e, error) => {
      this.setLast('denied', String(error ?? ''))
      this.d.log(`aviso no mostrado: ${String(error ?? '').slice(0, 120)}`)
    })
    this.delivered.delete(id)
    this.delivered.set(id, n)
    while (this.delivered.size > 80) this.delivered.delete(this.delivered.keys().next().value!)
    this.shown = rememberShown(this.shown, { id, tap, ...(c.actionIds ? { actionIds: c.actionIds } : {}), at: Date.now() })
    this.write('notices-shown.json', JSON.stringify(this.shown))
    n.show()
  }

  /** Click, buttons and reply of one notification (a new one, or one from before a restart). */
  private wire(n: ElectronNotification, id: string, tap: Tap, actionIds?: string[]) {
    const forget = () => this.delivered.get(id) === n && this.delivered.delete(id)
    n.on('click', () => {
      forget()
      this.d.reveal()
      this.d.command('notification', tap)
    })
    n.on('action', (details: any, index?: number) => {
      forget()
      const i = typeof details?.actionIndex === 'number' ? details.actionIndex : index
      void this.answer(tap, typeof i === 'number' ? { index: i, actionIds } : {})
    })
    n.on('reply', (details: any, reply?: string) => {
      forget()
      const text = typeof details?.reply === 'string' ? details.reply : reply
      void this.answer(tap, { text })
    })
    n.on('close', forget)
  }

  /** Restore actions and withdraw alerts settled while this Mac had no live event connection. */
  private async reattach() {
    if (process.platform !== 'darwin' || !this.d.ready()) return
    try {
      const old = await this.e.Notification.getHistory?.() ?? []
      if (this.stopped) return
      for (const n of old) {
        const s = this.shown.find((x) => x.id === n.id)
        if (!s || this.delivered.has(n.id)) continue
        this.wire(n, n.id, s.tap, s.actionIds)
        this.delivered.set(n.id, n)
      }
      // The Mac may have slept through a read or a deletion. Its system history can outlast our click cache.
      const ids = [...new Set([...old.map(n => n.id), ...this.shown.map(s => s.id)])]
        .filter(id => id.startsWith('ntf_') || id.startsWith('apr:'))
      for (let offset = 0; offset < ids.length; offset += 200) {
        const batch = ids.slice(offset, offset + 200)
        const result = await this.d.call('POST', '/api/push/mac/retired', { ids: batch })
        if (this.stopped) return
        if (Array.isArray(result?.ids)) this.clear(result.ids.filter((id: string) => batch.includes(id)))
      }
    } catch (e) {
      this.d.log(`avisos anteriores: ${(e as Error).message}`)
    }
  }

  /**
   * A question's button or reply, answered straight to the server: Faro stays where it is. If it cannot be sent, or
   * the question is no longer open, one quiet notification says so.
   */
  private async answer(tap: Tap, a: { index?: number; actionIds?: string[]; text?: string }) {
    if (!tap.askId) {
      this.d.reveal()
      return this.d.command('notification', tap)
    }
    let body: ReturnType<typeof noticeAnswer> = null
    try {
      const ask = await this.d.call('GET', `/api/asks/${encodeURIComponent(tap.askId)}`)
      body = noticeAnswer(ask as Parameters<typeof noticeAnswer>[0], a)
    } catch { /* Without canonical policy/IDs, open the card instead of sending a stale response. */ }
    if (!body) {
      this.d.reveal()
      return this.d.command('notification', tap)
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await this.d.call('POST', `/api/asks/${encodeURIComponent(tap.askId)}/answer`, body)
        if (tap.noticeId) {
          this.clear([tap.noticeId])
          await this.d.call('POST', '/api/notifications/seen', { ids: [tap.noticeId], read: true }).catch(() => undefined)
        }
        return
      } catch (e) {
        if (/422/i.test((e as Error).message)) {
          this.d.reveal()
          return this.d.command('notification', tap)
        }
        if (/ya no está abierta|no encontrada|409|404/i.test((e as Error).message)) {
          this.post(`askr:${tap.askId}`, { title: tx('notices.esaPreguntaYaNoEstaAbierta'), body: tx('notices.abrelaEnFaroParaVerEnQue') }, { target: tap.target })
          return
        }
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
      }
    }
    this.post(`askr:${tap.askId}`, { title: tx('notices.noPudeEnviarTuRespuesta'), body: tx('notices.abrelaEnFaroYVuelveA') }, { askId: tap.askId, target: tap.target })
  }

  /**
   * «Borrar todo»: every notification Faro showed leaves Notification Center, approvals, questions and the catch-up
   * summary included, and the list of what was shown (with where each one opens) is emptied.
   */
  private clearAll() {
    const ids = [...new Set([...this.delivered.keys(), ...this.shown.map((s) => s.id), 'faro-catch-up'])]
    for (let i = 0; i < ids.length; i += 200) this.clear(ids.slice(i, i + 200))
    this.shown = []
    this.write('notices-shown.json', '[]')
  }

  clear(ids: string[]) {
    const list = [...new Set(ids.filter(x => typeof x === 'string' && x.length <= 120))]
    if (!list.length) return
    const retired = new Set(list)
    const kept = this.shown.filter(s => !retired.has(s.id))
    if (kept.length !== this.shown.length) {
      this.shown = kept
      this.write('notices-shown.json', JSON.stringify(kept))
    }
    for (const id of list) {
      this.delivered.get(id)?.close()
      this.delivered.delete(id)
    }
    if (process.platform === 'darwin' && list.length) {
      try {
        for (let offset = 0; offset < list.length; offset += 200) this.e.Notification.remove?.(list.slice(offset, offset + 200))
      } catch {}
    }
  }

  // ── What the page says ────────────────────────────────────────────────────────────────────────────────

  setContext(raw: any) {
    if (!raw || typeof raw !== 'object') return
    const view = raw.view && typeof raw.view === 'object' && typeof raw.view.kind === 'string' ? { kind: raw.view.kind.slice(0, 30), ...(typeof raw.view.id === 'string' ? { id: raw.view.id.slice(0, 100) } : {}) } : { kind: 'other' }
    const chats = Array.isArray(raw.chats) ? raw.chats.filter((x: unknown) => typeof x === 'string' && (x as string).length <= 100).slice(0, 10) : []
    this.context = { visible: raw.visible === true, focused: raw.focused === true, view, chats, at: Date.now() }
  }

  // ── Permission ────────────────────────────────────────────────────────────────────────────────────────

  private loadAddon() {
    if (this.addon !== undefined) return this.addon
    this.addon = null
    try {
      if (this.d.addon && existsSync(this.d.addon)) {
        const m = { exports: {} as any }
        process.dlopen(m, this.d.addon)
        if (typeof m.exports?.settings === 'function') this.addon = m.exports
      }
    } catch (e) {
      this.d.log(`avisos: no pude cargar faro_notices (${(e as Error).message})`)
    }
    return this.addon
  }

  /** macOS's own answer about Faro (never a prompt), or what the last notification showed. */
  async status(): Promise<NoticeStatus & { bundleId?: string }> {
    if (!this.e.Notification.isSupported()) return { supported: false, state: 'unknown', source: 'none' }
    let settings: MacSettings | undefined
    const addon = this.loadAddon()
    if (addon) settings = await Promise.race([addon.settings().catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), 2000))])
    return { ...permissionFrom(settings, this.last()), ...(settings?.bundleId ? { bundleId: settings.bundleId } : {}) }
  }

  /** The server knows whether this Mac can show Faro's notices (Ajustes on the iPhone, and where notices go). */
  private async reportPermission() {
    if (!this.d.ready()) return
    const s = await this.status().catch(() => undefined)
    if (!s) return
    const permission = !s.supported ? 'unsupported' : s.state
    await this.d.call('PUT', '/api/notifications/device', { permission }).catch(() => undefined)
  }
}
