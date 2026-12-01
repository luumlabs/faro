import { useCallback, useEffect, useRef, useState } from 'react'
import { setPaused, useAct } from '../ajustes/acts.ts'
import { allowNotices, dismissNotice, dismissNotices, holdLine, openTap, useNoticeLine, useNoticeOffer } from '../api/notifications.ts'
import { TOLD_WHOLE, toldShown, type ToldLine } from '../api/notices/rules.ts'
import { ControlArt } from '../art/ControlArt.tsx'
import { dismissToast, holdToasts, useStore } from '../api/store.ts'
import { clock, dayShort } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { Learned } from './Learned.tsx'

/*
 * Lo que Faro dice cuando ella no lo está mirando, dentro de la ventana:
 *   - arriba, una frase que se va sola: un aviso que llega mientras está en Faro (tocarla lleva a lo que señala), y
 *     lo que hay que decir y no tiene dónde (un error cuando su tarjeta ya se fue, algo que no se pudo guardar).
 *     «Aprendí algo de ti» se puede mirar: tocarla (o dejar el cursor en ella) abre lo que aprendió, y mientras está
 *     abierto ninguna frase se va;
 *   - en la Bitácora, en líneas: lo que le dije y no ha visto, si quiere que la avise, y que estoy en pausa.
 * Nunca un cuadro que haya que cerrar. El texto de un aviso viene de fuera: llega aquí ya plano y recortado
 * (api/notices/rules.ts) y se pinta como texto.
 */
const NOTICE_EXIT_MS = 320
type ShownNoticeLine = NonNullable<ReturnType<typeof useNoticeLine>>

export function Notices() {
  const toasts = useStore((s) => s.toasts)
  const line = useNoticeLine()
  // What she is reading (the bubble of something learned) does not leave while she reads it.
  const [reading, setReading] = useState(false)
  const [leavingIds, setLeavingIds] = useState<number[]>([])
  const exitTimers = useRef<Map<number, number>>(new Map())
  const [shownLine, setShownLine] = useState<{ line: ShownNoticeLine; leaving: boolean } | null>(() => (line ? { line, leaving: false } : null))

  const leaveToast = useCallback((id: number) => {
    if (exitTimers.current.has(id)) return
    setLeavingIds((prev) => (prev.includes(id) ? prev : [...prev, id]))
    const timer = window.setTimeout(() => {
      exitTimers.current.delete(id)
      setLeavingIds((prev) => prev.filter((x) => x !== id))
      dismissToast(id)
    }, NOTICE_EXIT_MS)
    exitTimers.current.set(id, timer)
  }, [])

  useEffect(() => {
    if (line) {
      setShownLine({ line, leaving: false })
      return
    }
    setShownLine((cur) => (cur ? { ...cur, leaving: true } : null))
    const timer = window.setTimeout(() => setShownLine((cur) => (cur?.leaving ? null : cur)), NOTICE_EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [line])

  useEffect(() => {
    const active = new Set(toasts.map((n) => n.id))
    for (const [id, timer] of exitTimers.current) {
      if (!active.has(id)) {
        window.clearTimeout(timer)
        exitTimers.current.delete(id)
      }
    }
  }, [toasts])

  useEffect(
    () => () => {
      for (const timer of exitTimers.current.values()) window.clearTimeout(timer)
      exitTimers.current.clear()
    },
    [],
  )

  useEffect(() => {
    holdToasts(reading)
    return () => holdToasts(false)
  }, [reading])
  useEffect(() => {
    if (!toasts.length || reading) return
    const timers = toasts.map((n) => window.setTimeout(() => leaveToast(n.id), n.tone === 'error' ? 7000 : 4500))
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  }, [toasts, reading, leaveToast])
  // The live region stays in the page, empty when there is nothing to say: one that appears together with its text is
  // not announced reliably by VoiceOver.
  return (
    <div className="notices" role="status" aria-live="polite">
      {shownLine && (
        <button
          key={`aviso:${shownLine.line.key}`}
          type="button"
          className={`notice notice-told${shownLine.leaving ? ' is-leaving' : ''}`}
          onClick={() => openTap(shownLine.line.tap)}
          onPointerEnter={() => holdLine(true)}
          onPointerLeave={() => holdLine(false)}
          onFocus={() => holdLine(true)}
          onBlur={() => holdLine(false)}
        >
          <b>{shownLine.line.title}</b>
          {shownLine.line.body && <span>{shownLine.line.body}</span>}
        </button>
      )}
      {toasts.slice(-3).map((n) =>
        n.learned?.length ? (
          <Learned key={n.id} ids={n.learned} className="notice-learned" onOpen={setReading}>
            <span className={`notice notice-memory${leavingIds.includes(n.id) ? ' is-leaving' : ''}`}>
              <b>{n.title}</b>
              {n.body ? ` ${n.body}` : ''}
            </span>
          </Learned>
        ) : (
          <button key={n.id} type="button" className={`notice${n.tone === 'error' ? ' bad' : ''}${leavingIds.includes(n.id) ? ' is-leaving' : ''}`} onClick={() => leaveToast(n.id)}>
            <b>{n.title}</b>
            {n.body ? ` ${n.body}` : ''}
          </button>
        ),
      )}
    </div>
  )
}

const sameDay = (at: string) => new Date(at).toDateString() === new Date().toDateString()

/** «Te aviso»: lo que le dije y no ha visto. Cada línea lleva a lo que señala o se puede marcar vista sin salir. */
/**
 * «Te aviso». `all`: the list is unfolded (the page holds it, because only what is drawn counts as seen:
 * api/notifications.ts useTold); `onAll` folds and unfolds it.
 */
export function Told({
  lines,
  all = false,
  onAll,
  onDismiss = dismissNotice,
  onDismissAll = dismissNotices,
}: {
  lines: (ToldLine & { id: string; at: string })[]
  all?: boolean
  onAll?: (all: boolean) => void
  onDismiss?: (id: string) => void
  onDismissAll?: (ids: string[]) => void
}) {
  if (!lines.length) return null
  const shown = toldShown(lines, all)
  return (
    <section id="bt-told-sec" className="bt-section" aria-labelledby="bt-told">
      <div className="bt-section-head">
        <h2 id="bt-told" className="bt-label">
          {t('avisos.teAviso')}
        </h2>
        {/* With several, one touch says she has seen them all. */}
        {lines.length > 2 && (
          <button type="button" className="told-dismiss told-all" onClick={() => onDismissAll(lines.map((l) => l.id))}>
            <ControlArt name="picked" className="told-tick" />
            <span>{t('avisos.todoVisto')}</span>
          </button>
        )}
      </div>
      <ul className="told">
        {shown.map((l) => (
          <li key={l.id} className={l.urgent ? 'is-urgent' : undefined}>
            <div className="told-row">
              {(() => {
                const words = (
                  <>
                    <span className="done-when">{l.at ? (sameDay(l.at) ? clock(l.at) : dayShort(l.at)) : ''}</span>
                    <span className="told-words">
                      <span className="told-title">{l.title}</span>
                      {l.body && <small>{l.body}</small>}
                      {/* What a digest bundled, one short line each: this is where it is read. */}
                      {l.items?.length ? (
                        <span className="told-items">
                          {l.items.map((item, i) => (
                            <small key={i}>{item}</small>
                          ))}
                        </span>
                      ) : null}
                      {l.where && <small className="told-where">{l.answers ? `${l.where} · ${t('avisos.nRespuestas', { n: l.answers })}` : l.where}</small>}
                      {l.why && <span className="told-why">{t('avisos.porQueSono', { why: l.why })}</span>}
                    </span>
                  </>
                )
                // A line that leads somewhere is touched whole; one that is read right here is only words.
                return l.still ? (
                  <div className="told-line is-still">{words}</div>
                ) : (
                  <button type="button" className="told-line" onClick={() => openTap(l.tap)}>
                    {words}
                  </button>
                )
              })()}
              {/* A small drawn tick at the end of the line: the words are the line's, and «Todo visto» above says what it does. */}
              <button type="button" className="told-dismiss" aria-label={`${t('avisos.descartarAviso')}: ${l.title}`} title={t('avisos.marcarVisto')} onClick={() => onDismiss(l.id)}>
                <ControlArt name="picked" className="told-tick" />
              </button>
            </div>
          </li>
        ))}
      </ul>
      {lines.length > shown.length || (all && lines.length > TOLD_WHOLE) ? (
        <button type="button" className="link bt-more" aria-expanded={all} onClick={() => onAll?.(!all)}>
          {all ? t('ui.mostrarMenos') : t('ui.verTodo', { n: lines.length })}
        </button>
      ) : null}
    </section>
  )
}

/**
 * Lo que no depende de lo que haya hoy: que estoy en pausa (y cómo reanudarme) y si quiere que la avise. `part`: la
 * pausa va arriba (explica por qué nada se mueve); el ofrecimiento, al pie de la hoja, nunca encima de lo que
 * espera su respuesta.
 */
export function Standing({ part }: { part: 'pause' | 'offer' }) {
  const paused = useStore((s) => !!s.settings?.paused) && part === 'pause'
  const offer = useNoticeOffer() && part === 'offer'
  const resume = useAct()
  const allow = useAct()
  if (!paused && !offer) return null
  return (
    <div className="bt-standing">
      {paused && (
        <p className="bt-stand" role="status">
          {t('avisos.enPausa')}{' '}
          <button type="button" className="link" disabled={resume.busy} onClick={() => void resume.run(() => setPaused(false))}>
            {t('avisos.reanudar')}
          </button>
          {resume.failed && <span className="bt-stand-bad"> {resume.failed}</span>}
        </p>
      )}
      {offer && (
        <p className="bt-stand">
          {t('avisos.ofrecer')}{' '}
          <button type="button" className="link" disabled={allow.busy} onClick={() => void allow.run(allowNotices)}>
            {t('avisos.avisame')}
          </button>
        </p>
      )}
    </div>
  )
}
