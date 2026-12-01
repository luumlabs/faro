import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../api/client.ts'
import { api } from '../api/store.ts'
import { t, type Key } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import '../styles/guest-desktop.css'

type Mode = 'available' | 'mine' | 'chat' | 'busy'
type State = { platform?: 'macos' | 'wayland'; canPaste?: boolean; session: string; revision: number; width: number; height: number; mode: Mode }
type Frame = State & { frame: string; title: string; image: string }
type Poll = State & { frame?: string; title?: string; image?: string; unchanged?: boolean }
const labels: Record<Mode, Key> = {
  available: 'chat.guestAvailable', mine: 'chat.guestMine', chat: 'chat.guestAgent', busy: 'chat.guestBusy',
}

export function GuestDesktopButton({ conversation, connected }: { conversation: string; connected: boolean }) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="link guest-open" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t('chat.guestDesktop')}</button>
    {open && <GuestDesktopPanel conversation={conversation} connected={connected} close={() => setOpen(false)} />}
  </>
}

function GuestDesktopPanel({ conversation, connected, close }: { conversation: string; connected: boolean; close(): void }) {
  const path = '/api/guest-desktop/' + encodeURIComponent(conversation)
  const dialog = useRef<HTMLDialogElement>(null)
  const pending = useRef(false)
  const [status, setStatus] = useState<State | null>(null)
  const [frame, setFrame] = useState<Frame | null>(null)
  const lastFrame = useRef<Frame | null>(null)
  const [permissionHint, setPermissionHint] = useState<Key | null>(null)
  const [online, setOnline] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const [pointer, setPointer] = useState('left')
  const [terminal, setTerminal] = useState(false)
  const [draft, setDraft] = useState('')
  const [refresh, setRefresh] = useState(0)
  useEffect(() => { if (connected) dialog.current?.showModal() }, [connected])
  useEffect(() => {
    if (!connected) {
      lastFrame.current = null
      setFrame(null)
      setStatus(null)
      setPermissionHint(null)
      setOnline(false)
      return
    }
    if (busy) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    let request: AbortController | undefined
    async function poll() {
      if (!active || document.hidden || pending.current) return
      request?.abort()
      const current = new AbortController()
      request = current
      let interval = 1800
      try {
        const previous = lastFrame.current
        const url = path + '/frame?poll=1' + (previous ? '&after=' + previous.frame : '')
        const state = await api().get<Poll>(url, current.signal)
        if (!active || current.signal.aborted || pending.current) return
        let picture: Frame | null = null
        if (state.unchanged && previous && state.session === previous.session && state.frame === previous.frame) {
          picture = previous
        } else if (state.frame && typeof state.image === 'string') {
          picture = { ...state, image: state.image, frame: state.frame, title: state.title ?? '' }
        }
        lastFrame.current = picture
        const { session, revision, mode, width, height, platform, canPaste } = state
        setPermissionHint(null)
        setStatus(old => old && old.mode === state.mode && old.session === state.session && old.revision === state.revision &&
          old.width === state.width && old.height === state.height && old.platform === platform && old.canPaste === canPaste ? old : { session, revision, mode, width, height, platform, canPaste })
        setFrame(picture)
        setOnline(true)
        if (picture) interval = state.unchanged ? 1200 : 650
      } catch (err) {
        if (active && !current.signal.aborted && !pending.current) {
          lastFrame.current = null
          setPermissionHint(err instanceof ApiError && err.status === 428 ? 'chat.guestPermissions' :
            err instanceof ApiError && err.status === 412 ? 'chat.shareWayland' : null)
          setOnline(false)
          setFrame(null)
        }
      } finally {
        if (active && !current.signal.aborted && !document.hidden) timer = setTimeout(poll, interval)
      }
    }
    const visible = () => {
      clearTimeout(timer)
      request?.abort()
      if (document.hidden) { lastFrame.current = null; setFrame(null); setOnline(false) } else void poll()
    }
    document.addEventListener('visibilitychange', visible)
    void poll()
    return () => { active = false; request?.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', visible) }
  }, [path, refresh, busy, connected])

  async function send(method: 'control' | 'input', body: Record<string, unknown>) {
    if (pending.current || !online || !connected) return false
    pending.current = true
    setBusy(true)
    setFeedback(false)
    try {
      await api().post(path + '/' + method, body)
      if (method === 'control') { lastFrame.current = null; setFrame(null) }
      return true
    } catch { setFeedback(true); return false }
    finally {
      setOnline(false)
      pending.current = false
      setBusy(false)
      setRefresh(value => value + 1)
    }
  }
  function control(change: string) {
    if (status) void send('control', { change, session: status.session, revision: status.revision })
  }
  async function input(action: Record<string, unknown>) {
    if (!frame || frame.mode !== 'mine') return false
    return send('input', { session: frame.session, frame: frame.frame, id: crypto.randomUUID(), action })
  }
  function point(target: HTMLElement, clientX: number, clientY: number, operation: string) {
    if (!frame) return
    const rect = target.getBoundingClientRect()
    const x = Math.min(frame.width - 1, Math.max(0, Math.floor((clientX - rect.left) * frame.width / rect.width)))
    const y = Math.min(frame.height - 1, Math.max(0, Math.floor((clientY - rect.top) * frame.height / rect.height)))
    if (operation === 'up' || operation === 'down') void input({ kind: 'scroll', x, y, steps: operation === 'up' ? -3 : 3 })
    else void input({ kind: 'click', x, y, button: operation })
  }
  // Keep the open panel and its unsent text with this chat while the base reconnects.
  if (!connected) return null
  const mac = status?.platform === 'macos'
  const shared = status?.platform === 'wayland'
  return <dialog ref={dialog} className="guest-desk" aria-labelledby="guest-heading" onCancel={close} onClose={close}>
    <header>
      <h2 id="guest-heading">{t(shared ? 'chat.sharedScreen' : 'chat.guestDesktop')}</h2>
      <button type="button" className="btn quiet" onClick={close} aria-label={t('chat.guestClose')}><Icon name="close" size={18} /></button>
    </header>
    <p aria-live="polite">{permissionHint ? t(permissionHint) : feedback ? t('chat.guestRecheck') : status && (online || busy) ? t(labels[status.mode]) : t('chat.guestConnecting')}</p>
    {frame && <div className="guest-caption">
      <p className="guest-window">{frame.title}</p>
      <button type="button" className="link" aria-pressed={zoomed} onClick={() => setZoomed(value => !value)}>{t(zoomed ? 'chat.guestFit' : 'chat.guestZoom')}</button>
    </div>}
    {frame && <div className="guest-viewport"><button type="button" className="guest-image" style={zoomed ? { width: frame.width, minWidth: '100%' } : undefined} disabled={frame.mode !== 'mine' || busy || !online} aria-label={t('chat.guestScreen')}
      onContextMenu={event => { event.preventDefault(); point(event.currentTarget, event.clientX, event.clientY, 'right') }}
      onKeyDown={event => {
        const keys: Record<string, string> = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Return', Backspace: 'BackSpace' }
        const key = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' ? (mac ? 'cmd+s' : 'ctrl+s') : keys[event.key]
        if (key) { event.preventDefault(); if (!event.repeat) void input({ kind: 'key', key }) }
      }}
      onClick={event => { if (event.detail) point(event.currentTarget, event.clientX, event.clientY, pointer) }}><img width={frame.width} height={frame.height} alt={t('chat.guestScreen')} src={'data:image/jpeg;base64,' + frame.image} draggable={false} /></button></div>}
    {status && <div className="guest-controls">
      {(status.mode === 'available' || status.mode === 'chat') && <button type="button" className="btn" disabled={!online} onClick={() => control('take')}>{t('chat.guestTake')}</button>}
      {(status.mode === 'available' || status.mode === 'mine') && <button type="button" className="btn" disabled={!online} onClick={() => control('give')}>{t('chat.guestGive')}</button>}
      {status.mode === 'mine' && <button type="button" className="link" disabled={!online} onClick={() => control('release')}>{t('chat.guestRelease')}</button>}
    </div>}
    {status?.mode === 'mine' && <>
      <div className="guest-controls">
        {!shared && <button type="button" className="btn" disabled={!frame || busy || !online} onClick={() => void input(mac ? { kind: 'key', key: 'cmd+space' } : { kind: 'open', app: 'editor' })}>{t(mac ? 'chat.guestSearchApps' : 'chat.guestEditor')}</button>}
        <button type="button" className="btn quiet" disabled={!frame || busy || !online} onClick={() => void input({ kind: 'key', key: mac ? 'cmd+s' : 'ctrl+s' })}>{t('chat.guestSave')}</button>
        <label className="guest-pointer">{t('chat.guestPointer')}
          <select value={pointer} onChange={e => setPointer(e.target.value)}>
            {([['left','chat.guestClick'], ['right','chat.guestRight'], ['up','chat.guestUp'], ['down','chat.guestDown']] as const).map(([value, label]) =>
              <option key={value} value={value}>{t(label)}</option>)}
          </select>
        </label>
      </div>
      <details className="guest-more">
        <summary>{t('chat.guestMore')}</summary>
        <div className="guest-controls">
          {!mac && !shared && ([['files','chat.guestFiles'], ['terminal','chat.guestTerminal']] as const).map(([app, label]) =>
            <button key={app} type="button" className="btn quiet" disabled={!frame || busy || !online} onClick={() => void input({ kind: 'open', app })}>{t(label)}</button>)}
          {([[mac ? 'cmd+shift+g' : 'ctrl+l','chat.guestFilePath'], ['Tab','chat.guestTab'], ['Return','chat.guestEnter'], ['Escape','chat.guestEscape'], ['BackSpace','chat.guestBackspace']] as const).map(([key, label]) =>
            <button key={key} type="button" className="btn quiet" disabled={!frame || busy || !online} onClick={() => void input({ kind: 'key', key })}>{t(label)}</button>)}
        </div>
      </details>
      {shared && !status.canPaste ? <p>{t('chat.guestClipboard')}</p> : <form onSubmit={async e => {
        e.preventDefault()
        const value = draft
        if (value && await input({ kind: 'text', text: value, ...(shared && terminal ? { terminal: true } : {}) })) setDraft(current => current === value ? '' : current)
      }}>
        <label htmlFor="guest-text">{t(shared ? 'chat.guestPaste' : 'chat.guestType')}</label>
        <textarea id="guest-text" value={draft} maxLength={4000} rows={2} onChange={e => setDraft(e.target.value)} />
        {shared && <label><input type="checkbox" checked={terminal} onChange={e => setTerminal(e.target.checked)} /> {t('chat.guestTerminalPaste')}</label>}
        <button type="submit" className="btn" disabled={!draft || !frame || busy || !online}>{t('chat.guestInsert')}</button>
      </form>}
    </>}
  </dialog>
}
