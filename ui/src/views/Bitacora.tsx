import { useState } from 'react'
import { useNow } from '../chat/hooks.ts'
import { HeldControlBar } from '../chat/Handoff.tsx'
import { pendingNow } from '../api/asks.ts'
import { openTarget, useTold } from '../api/notifications.ts'
import { requestSay, useStore, type ActiveHandoff, type Agent, type TaskProgress } from '../api/store.ts'
import { healthHeading, useComing, useToday, type AgendaItem, type DoneItem, type Today } from '../api/today.ts'
import { plainStep } from '../components/chat/steps.ts'
import { dayDate, dayLines, isTomorrow } from '../components/coming.ts'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { SkyBirds } from '../art/SkyBirds.tsx'
import { Wash } from '../art/Wash.tsx'
import { keyedApproval } from '../components/approval-model.ts'
import { clock, dayMonth, weekday } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { Learned } from '../ui/Learned.tsx'
import { AskCard } from '../ui/AskCard.tsx'
import { Standing, Told } from '../ui/Notices.tsx'
import { SafePermission } from '../ui/SafePermission.tsx'
import { Trouble } from '../ui/Trouble.tsx'
import { greeting, hora, type Hora } from '../words.ts'

/*
 * La Bitácora: la hoja del día del cuaderno de Faro. Papel, tinta, acuarela y la luz del faro; ninguna caja salvo la
 * tarjeta de una pregunta.
 *   - Arriba, el cielo de esa hora (la aguada) con el faro, el saludo, una frase que dice cómo está el día y, en una
 *     línea de tinta, lo que hay ahora (cada palabra lleva a su parte) y «Hablar con Faro».
 *   - La hoja: a la izquierda lo que Faro le pregunta, lo que le avisó y lo que ha hecho; al margen, bajo el faro, su
 *     día como una línea de horas y lo que viene. En una ventana estrecha (el teléfono, el iPad de pie) no hay
 *     margen: el día va justo después de lo que espera su respuesta, antes de los avisos y de lo hecho.
 *   - Cada cosa a su hora: lo siguiente del día se dice arriba («Comida con Lucía, en 34 min»), y al caer la tarde
 *     la hoja enseña ya lo de mañana sin que lo pida.
 */

/** La aguada de la cabecera, según la hora: amanecer, pleno día, atardecer y noche. */
const SKY: Record<Hora, 'dawn' | 'noon' | 'dusk' | 'night'> = { alba: 'dawn', dia: 'noon', tarde: 'dusk', noche: 'night' }

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()
/** From this hour the page looks at the day to come: tomorrow is shown without a tap. */
export const EVENING_HOUR = 18

export const TIMELINE_COLLAPSE = 5

export interface QuickGlanceItem {
  id: string
  target: string
  label: string
  tone: 'lamp' | 'live' | 'ink'
}

/**
 * Builds the discreet clickable quick-jump items for the Bitácora header: only what is active right now. `next`: the
 * next thing of her day, said in place of how many there are («Comida con Lucía, en 34 min», «18:30 Clase de cerámica»).
 */
export function quickGlance(counts: { handoffs: number; waiting: number; told: number; running: number; agenda: number }, next?: string): QuickGlanceItem[] {
  const out: QuickGlanceItem[] = []
  if (counts.handoffs > 0) out.push({ id: 'handoff', target: 'bt-handoff', label: t('ui.resumenControl'), tone: 'lamp' })
  if (counts.waiting > 0) out.push({ id: 'ask', target: 'bt-ask-sec', label: t('ui.resumenPendientes', { n: counts.waiting }), tone: 'lamp' })
  if (counts.told > 0) out.push({ id: 'told', target: 'bt-told-sec', label: t('ui.resumenAvisos', { n: counts.told }), tone: 'ink' })
  if (counts.running > 0) out.push({ id: 'running', target: 'bt-done-sec', label: t('ui.resumenEnMarcha', { n: counts.running }), tone: 'live' })
  if (counts.agenda > 0) out.push({ id: 'day', target: 'bt-day-sec', label: next || t('ui.resumenHoy', { n: counts.agenda }), tone: 'ink' })
  return out
}

export interface LiveRunItem {
  conversationId: string
  agentId?: string
  title?: string
  step?: string
  steps?: number
}

/**
 * Combines `/api/today` running items with live store `running` + `taskProgress`, keeping each conversation once.
 *  - Drops stale `today.running` entries whose run has ended in the live store or whose `taskProgress.status !== 'running'`.
 *  - Preserves incognito privacy: only reveals subject/step (`title`, `currentStep`, `steps`) when `today.running`
 *    explicitly provided a non-incognito `title` (server/src/services/today.ts omits `title` for incognito chats).
 */
export function activeRunsView(
  todayRunning: Today['running'] | undefined,
  storeRunning: Record<string, string>,
  taskProgress: Record<string, TaskProgress>,
  _agents: readonly Agent[],
  liveReady = false,
): LiveRunItem[] {
  const seen = new Set<string>()
  const out: LiveRunItem[] = []
  const byToday = new Map<string, Today['running'][number]>()
  for (const r of todayRunning ?? []) if (r.conversationId) byToday.set(r.conversationId, r)
  const push = (conversationId: string, agentId?: string, todayEntry?: Today['running'][number]) => {
    if (!conversationId || seen.has(conversationId)) return
    const p = taskProgress[conversationId]
    if (p && p.status !== 'running') return
    seen.add(conversationId)
    const allowSubject = !!todayEntry && !todayEntry.incognito && !!todayEntry.title?.trim()
    out.push({
      conversationId,
      agentId: agentId || todayEntry?.agentId,
      ...(allowSubject ? { title: todayEntry!.title!.trim(), step: p?.currentStep ? plainStep(p.currentStep) : undefined, steps: p?.steps } : {}),
    })
  }
  for (const r of todayRunning ?? []) {
    if (liveReady && !(r.conversationId in storeRunning)) continue
    push(r.conversationId, r.agentId, r)
  }
  for (const [conversationId, agentId] of Object.entries(storeRunning)) {
    push(conversationId, agentId || undefined, byToday.get(conversationId))
  }
  return out
}

/** «He hecho» while it is folded: the newest few lines of today's log; `hidden` wait behind «Ver todo». */
export function foldTimeline(done: readonly DoneItem[], expanded: boolean): { items: DoneItem[]; total: number; hidden: number } {
  const items = !expanded && done.length > TIMELINE_COLLAPSE ? done.slice(0, TIMELINE_COLLAPSE) : [...done]
  return { items, total: done.length, hidden: done.length - items.length }
}

export function when(item: AgendaItem, now: Date): { time: string; soon?: string; past: boolean; overdue: boolean } {
  if (item.overdue) return { time: t('ui.atrasado'), past: false, overdue: true }
  if (!item.at || item.allDay) return { time: t('ui.todoElDia'), past: false, overdue: false }
  const at = new Date(item.at)
  const minutes = Math.round((at.getTime() - now.getTime()) / 60_000)
  return {
    time: clock(at),
    soon: minutes >= 0 && minutes <= 90 ? (minutes < 2 ? t('ui.ahora') : t('ui.enMin', { n: minutes })) : undefined,
    past: minutes < -30,
    overdue: false,
  }
}

/** An appointment of hers with an hour: what «next» can be. What Faro set itself to do is not her appointment. */
const hasHour = (a: AgendaItem) => !!a.at && !a.allDay && !a.overdue && a.kind !== 'task'

/**
 * The next thing of her day in a few words: what is near says how long is left, what is later its hour. When today
 * holds no more and `tomorrow` is given (the evening), tomorrow's first. Nothing when there is nothing ahead.
 */
export function nextUp(agenda: readonly AgendaItem[], now: Date, tomorrow: readonly AgendaItem[] = []): string | undefined {
  for (const a of agenda) {
    if (!hasHour(a)) continue
    const w = when(a, now)
    if (w.past) continue
    return w.soon ? t('ui.siguienteCerca', { title: a.title, soon: w.soon }) : t('ui.siguienteHora', { time: w.time, title: a.title })
  }
  const first = tomorrow.find(hasHour)
  return first ? t('ui.siguienteManana', { time: clock(new Date(first.at!)), title: first.title }) : undefined
}

/**
 * A day as a line of hours. `live`: it is today, so what is near, late or over shows it. What has no hour (all day, a
 * reminder that is late) leaves the hour column empty and says so under its name: the column is as wide as an hour.
 */
function DayLine({ items, now, live }: { items: readonly AgendaItem[]; now: Date; live?: boolean }) {
  return (
    <ol className="day">
      {items.map((a, i) => {
        const untimed = !!a.overdue || !!a.allDay || !a.at
        const w = live ? when(a, now) : { time: untimed ? t('ui.todoElDia') : clock(new Date(a.at!)), soon: undefined, past: false, overdue: false }
        const target = a.target
        const cls = w.overdue ? 'overdue' : w.soon ? 'now' : w.past ? 'past' : undefined
        return (
          <li key={`${a.title}:${a.at}:${i}`} className={cls}>
            <time>{untimed ? '' : w.time}</time>
            <span className="day-what">
              {target ? <button type="button" className="day-task" onClick={() => openTarget(target)}>{a.title}</button> : a.title}
              {a.where ? <small>{a.where}</small> : null}
              {a.kind === 'task' ? <small>{t('ui.loHaceFaro')}</small> : null}
            </span>
            {untimed ? <em className={w.overdue ? undefined : 'day-quiet'}>{w.time}</em> : w.soon && <em>{w.soon}</em>}
          </li>
        )
      })}
    </ol>
  )
}

/** A word of the header leads to its part of the page: it scrolls there and the part takes the focus (keyboard, VoiceOver). */
function jumpTo(targetId: string) {
  if (typeof document === 'undefined') return
  const el = document.getElementById(targetId)
  if (!el) return
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
  el.focus?.({ preventScroll: true })
}

/**
 * «Lo que viene»: one quiet line under her day that opens the days after it. Closed, it costs nothing (nothing is
 * read); open, each day that has something gets a few lines: her appointments and reminders, and what Faro set
 * itself to do for her that day (said under its name).
 * `early` (the evening): tomorrow is on the page without a tap, above the line, and the line opens the days after
 * it. It is the complete read (her Reminders too); until it arrives, what `/api/today` already knew of tomorrow
 * (`known`: her events and Faro's own tasks).
 */
function ComingDays({ now, early, known = [] }: { now: Date; early?: boolean; known?: readonly AgendaItem[] }) {
  const [open, setOpen] = useState(false)
  const { coming, failed } = useComing(open || !!early, now.toDateString())
  const morrow = early ? (coming ? (coming.days.find((day) => isTomorrow(day.date, now))?.items ?? []) : known) : []
  const { shown: first, more: rest } = dayLines([...morrow])
  const days = (coming?.days ?? []).filter((day) => !(early && isTomorrow(day.date, now)))
  return (
    <>
      {morrow.length > 0 && (
        <section className="coming-day bt-morrow" aria-labelledby="bt-morrow">
          <h3 id="bt-morrow">{t('ui.manana')}</h3>
          <DayLine items={first} now={now} />
          {rest > 0 && <p className="coming-more">{t('ui.yNMas', { n: rest })}</p>}
        </section>
      )}
      <div className={`coming${open ? ' open' : ''}`}>
        <button type="button" className="coming-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t('ui.loQueViene')}
          <Icon name="chevron" size={12} className="chev" />
        </button>
        {open &&
          (!coming ? (
            <p className="coming-none">{failed ? t('ui.noPudeLeerProximos') : t('ui.mirandoProximos')}</p>
          ) : !days.length ? (
            <p className="coming-none">{coming.pending ? t('ui.mirandoProximos') : t('ui.nadaProximosDias')}</p>
          ) : (
            days.map((day) => {
              const { shown, more } = dayLines(day.items)
              const date = dayDate(day.date)
              return (
                <section key={day.date} className="coming-day">
                  <h3>{isTomorrow(day.date, now) ? t('ui.manana') : `${weekday(date)}, ${dayMonth(date)}`}</h3>
                  <DayLine items={shown} now={now} />
                  {more > 0 && <p className="coming-more">{t('ui.yNMas', { n: more })}</p>}
                </section>
              )
            })
          ))}
      </div>
    </>
  )
}

export function Bitacora({ onTalk }: { onTalk: () => void }) {
  const name = useStore((s) => String(s.settings?.userName ?? '').trim())
  const approvals = useStore((s) => s.approvals ?? [])
  const asks = useStore((s) => (s.asks ?? []).filter(pendingNow))
  const storeRunning = useStore((s) => s.running ?? {})
  const liveReady = useStore((s) => !!s.ready)
  const taskProgress = useStore((s) => s.taskProgress ?? {})
  const handoffs = useStore((s) => (s.handoffs ?? []) as ActiveHandoff[])
  const agents = useStore((s) => s.agents ?? [])
  const working = Object.keys(storeRunning).length > 0
  const { today, failing, failed, online, retry, putAside, readAt } = useToday()
  const now = new Date(useNow(true, 60_000))
  // What needs her (questions, a held control, something broken) is known live, before the day is read.
  const heading = healthHeading(failing)
  const healthSummary = heading === 'ajustes.memoria' ? t('ui.buscoPorPalabras')
    : heading === 'ajustes.conQuePiensa' ? t('ui.conectaModeloParaConversar') : `${t(heading)}.`
  const owedNow = approvals.length + asks.length > 0 || handoffs.length > 0 || failing.length > 0
  const [timelineExpanded, setTimelineExpanded] = useState(false)
  // Her words for Faro, written in the field of this page.
  const [words, setWords] = useState('')
  const faroName = agents.find((a) => a.role === 'main')?.name ?? 'Faro'
  const [toldAll, setToldAll] = useState(false)
  const [handoffConfirming, setHandoffConfirming] = useState(false)
  const waiting = approvals.length + asks.length
  const keyed = keyedApproval(approvals)
  const agenda = (today?.agenda ?? []).filter((a) => !a.at || sameDay(new Date(a.at), now) || a.overdue)
  // At the end of the day the page looks ahead. What `/api/today` already knows of tomorrow (her events, Faro's own
  // tasks) is there at once; the complete read (her Reminders too) takes its place when it arrives (ComingDays).
  const evening = now.getHours() >= EVENING_HOUR
  const dayAfter = new Date(now)
  dayAfter.setDate(dayAfter.getDate() + 1)
  const tomorrow = evening ? (today?.agenda ?? []).filter((a) => !!a.at && !a.overdue && sameDay(new Date(a.at), dayAfter)) : []
  const done = today?.done ?? []
  const runs = activeRunsView(today?.running, storeRunning, taskProgress, agents, liveReady)
  const busy = runs.length > 0
  // Lo que le dije y no ha visto. Solo lo que la hoja pinta cuenta como visto: lo plegado tras «Ver todo», no.
  const told = useTold(today, toldAll)
  const timeline = foldTimeline(done, timelineExpanded)
  // Faro lee su calendario (dijo que sí): sin eso, un día sin citas no está «libre», está sin leer.
  const reads = today?.calendarPermission !== 'off'
  // Un día sin nada que la espere (ni preguntas, ni control retenido, ni fallos, ni avisos, ni citas) es una frase, y
  // el resto, aire. Lo que Faro haya hecho hoy no lo quita: va debajo, como en cualquier otro día.
  const calm = !!today && !failed && waiting === 0 && handoffs.length === 0 && failing.length === 0 && !busy && !agenda.length && !told.length && !today.agendaPending
  // «Todo en calma» no se dice con algo roto: entonces la frase es la de lo que falla, que va detallado debajo.
  // And not before the day is read: until then only what is known is said (what waits for her comes live).
  const sum = calm
    ? reads
      ? t('ui.diaEnCalma')
      : t('ui.nadaQuePreguntar')
    : !today && !owedNow
      ? ''
      : waiting === 0
      ? failing.length
        ? healthSummary
        : handoffs.length
          ? `${t('chat.controlRetenido')}.`
          : t('ui.nadaQuePreguntar')
      : waiting === 1
        ? t('ui.unaCosaEspera')
        : t('ui.variasEsperan', { n: waiting })
  // Lo que espera su respuesta (o lo que falla) se dice siempre: el titular del resumen lo escribe un agente y puede
  // seguirlo, nunca ocupar su sitio.
  const brief = today?.brief
  // The morning brief's headline and its weather are the morning's: by the evening they are old news and leave the header.
  const headline = evening ? undefined : brief?.headline
  const weather = evening ? undefined : brief?.weather
  const owed = waiting > 0 || failing.length > 0 || handoffs.length > 0
  // El titular es el del resumen de la mañana: tocarlo abre la conversación donde lo escribió, entero, y ahí se le contesta.
  const said =
    headline && brief?.agentId && brief.conversationId ? (
      <button type="button" className="bt-sum-open" onClick={() => openTarget({ kind: 'conversation', agentId: brief.agentId!, conversationId: brief.conversationId })}>
        {headline}
        <Icon name="chevron" size={12} className="chev" />
      </button>
    ) : (
      headline
    )
  // La cabecera es una ventana: la aguada cambia con la hora, y la luz del faro se enciende al caer la tarde.
  const band = hora(now.getHours())
  // The sentence that says what waits for her takes her to it: the line under the field does not say it again.
  const sumSaysWaiting = waiting > 0 && !!sum
  const glance = quickGlance({ handoffs: handoffs.length, waiting: sumSaysWaiting ? 0 : waiting, told: told.length, running: runs.length, agenda: agenda.length }, nextUp(agenda, now, tomorrow))
  // Not reaching the Mac, what is on the page is what was read then: it says so, and from when.
  const stale = !online && !!today && readAt > 0
  const hasPriority = handoffs.length > 0 || waiting > 0 || handoffConfirming

  return (
    <div className="bitacora">
      <header className="bt-head">
        <Wash scene={SKY[band]} />
        <SkyBirds variant="header" />
        <div className="column bt-head-in rise-in">
          <p className="bt-date">
            {`${weekday(now)}, ${dayMonth(now)}`}
            {(stale || weather) && (
              <span className="bt-weather">
                <span className="bt-sep" aria-hidden="true"> · </span>
                {stale ? t('ui.sinConexionDesde', { time: clock(new Date(readAt)) }) : weather}
              </span>
            )}
          </p>
          <h1 className="bt-hello">{greeting(now.getHours(), name || undefined)}</h1>
          {(sum || (!owed && headline)) && (
            <p className="bt-sum">
              {owed || !headline ? (
                sumSaysWaiting ? (
                  <button type="button" className="bt-sum-jump" onClick={() => jumpTo('bt-ask-sec')}>
                    {sum}
                  </button>
                ) : (
                  sum
                )
              ) : (
                said
              )}
            </p>
          )}
          {owed && headline && <p className="bt-sum bt-sum-more">{said}</p>}
          {/* Talking to Faro starts on the first page: what she writes here is sent in the conversation (api/store.ts
              `requestSay`) and she is taken to it; with nothing written, the button only takes her there. */}
          <form
            className="bt-ask"
            onSubmit={(e) => {
              e.preventDefault()
              requestSay(words)
              setWords('')
              onTalk()
            }}
          >
            <input className="bt-ask-field" value={words} onChange={(e) => setWords(e.target.value)} placeholder={t('chat.escribeleA', { name: faroName })} aria-label={t('chat.mensajePara', { name: faroName })} enterKeyHint="send" autoComplete="off" />
            <button type="submit" className="round send bt-ask-go" aria-label={words.trim() ? t('chat.enviar') : t('ui.hablarConFaro')} title={words.trim() ? t('chat.enviar') : t('ui.hablarConFaro')}>
              <AnswerArt act="send" size={20} />
            </button>
          </form>
          {glance.length > 0 && (
            <nav className="bt-glance" aria-label={t('ui.irASeccion')}>
              {glance.map((item) => (
                <button key={item.id} type="button" className={`bt-jump tone-${item.tone}`} onClick={() => jumpTo(item.target)}>
                  {item.tone === 'live' && <span className="bt-jump-dot" aria-hidden="true" />}
                  {item.tone === 'lamp' && <span className="bt-jump-mark" aria-hidden="true" />}
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
          )}
        </div>
        {/* The lighthouse shines softly in stop-motion while online, and sweeps playfully when working. */}
        <Lighthouse className="bt-light" size={158} lit={online || working} working={working} />
      </header>

      {/*
       * La hoja. `bt-top`: lo que pide su mano (una pregunta, un permiso, una ventana que le pasó, algo roto). `bt-side`:
       * su día (al margen en una ventana ancha; aquí, justo después). `bt-rest`: lo que Faro le avisó y lo que ha hecho.
       */}
      <div className="column bt-body">
        <div className="bt-top rise-in">
          <Standing part="pause" />

          {hasPriority && (
            <div className="bt-priority">
              <HeldControlBar inBitacora onConfirming={setHandoffConfirming} />
              {waiting > 0 && (
                <section id="bt-ask-sec" className="bt-section bt-turn" aria-labelledby="bt-ask" tabIndex={-1}>
                  <h2 id="bt-ask" className="bt-label">
                    {t('ui.tePregunto')}
                  </h2>
                  {approvals.map((a) => (
                    <SafePermission key={a.id} approval={a} keys={a.id === keyed?.id} />
                  ))}
                  {asks.map((a) => (
                    <AskCard key={a.id} ask={a} />
                  ))}
                </section>
              )}
            </div>
          )}

          {/* Lo que falla tiene su botón y va con lo que pide su mano: la frase de arriba ya lo anuncia. */}
          {failing.length > 0 && (
            <section className="bt-section" aria-labelledby="bt-health">
              <h2 id="bt-health" className="bt-label">
                {t(heading)}
              </h2>
              <ul className="health">
                {failing.map((p) => (
                  <Trouble key={p.id} part={p} onAside={() => putAside(p.id)} />
                ))}
              </ul>
            </section>
          )}
        </div>

        {today && !calm && (
          <aside id="bt-day-sec" className="bt-section bt-side rise-in" aria-labelledby="bt-day" tabIndex={-1}>
            <h2 id="bt-day" className="bt-label">
              {t('ui.hoy')}
            </h2>
            {agenda.length ? (
              <DayLine items={agenda} now={now} live />
            ) : (
              // El calendario puede tardar un momento, y puede que Faro no lo lea: hasta saberlo, el día no está «libre».
              <p className="quiet-line">{today.agendaPending ? t('ui.mirandoDia') : reads ? t('ui.diaLibre') : t('ui.sinCalendario')}</p>
            )}
            <ComingDays now={now} early={evening} known={tomorrow} />
          </aside>
        )}

        <div className="bt-rest rise-in">
          <Told lines={told} all={toldAll} onAll={setToldAll} />

          {/* No llegó: se dice, y se puede volver a intentar. Lo que ya estaba en pantalla, si lo había, se queda. */}
          {failed && (
            <div className="bt-section bt-say" role="alert">
              <p className="quiet-line">{t('ui.sinLeerDia')}</p>
              <button type="button" className="link" onClick={retry}>
                {t('ui.reintentar')}
              </button>
            </div>
          )}

          {/* Mientras llega no se afirma nada: ni «no he hecho nada» ni «tu día está libre». */}
          {!today && !failed && (
            <p className="quiet-line" role="status">
              {online ? t('ui.mirandoDia') : t('ui.sinConexion')}
            </p>
          )}

          {/* El diario de hoy: solo cuando hay algo que contar (o Faro está en ello). Un día sin nada hecho no lo dice. */}
          {(busy || timeline.items.length > 0) && (
            <section id="bt-done-sec" className="bt-section" aria-labelledby="bt-done" tabIndex={-1}>
              <h2 id="bt-done" className="bt-label">
                {t('ui.heHecho')}
              </h2>
              {busy && (
                <ul className="bt-running" aria-label={t('ui.enMarcha')}>
                  {runs.map((r) => (
                    <li key={r.conversationId}>
                      <button
                        type="button"
                        className="working bt-run-line"
                        onClick={() => (r.agentId ? openTarget({ kind: 'conversation', agentId: r.agentId, conversationId: r.conversationId }) : onTalk())}
                      >
                        <span className="work-dot" aria-hidden="true" />
                        <span className="bt-run-copy">
                          <span className="bt-run-title">{r.title ? t('ui.trabajandoEn', { what: r.title }) : t('ui.trabajando')}</span>
                          {(r.step || (r.steps ?? 0) > 0) && (
                            <span className="bt-run-step">
                              {r.step}
                              {r.step && (r.steps ?? 0) > 0 ? ' · ' : ''}
                              {(r.steps ?? 0) > 0 ? t('ui.pasosHechos', { n: r.steps! }) : ''}
                            </span>
                          )}
                        </span>
                        <Icon name="chevron" size={12} className="chev" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {timeline.items.length > 0 && (
                <>
                  <ul className="done bt-timeline">
                    {timeline.items.map((d) => (
                      <li key={d.id} className={d.kind === 'memory' ? 'is-memory' : undefined}>
                        {d.parts?.length ? (
                          <Learned ids={d.parts}>
                            <span className="done-when">{clock(d.at)}</span>
                            <span>{d.text}</span>
                            <Icon name="down" size={12} className="chev" />
                          </Learned>
                        ) : d.agentId && d.conversationId ? (
                          <button type="button" className="done-line" onClick={() => openTarget({ kind: 'conversation', agentId: d.agentId!, conversationId: d.conversationId })}>
                            <span className="done-when">{clock(d.at)}</span>
                            <span>{d.text}</span>
                            <Icon name="chevron" size={12} className="chev" />
                          </button>
                        ) : (
                          <>
                            <span className="done-when">{clock(d.at)}</span>
                            <span className="selectable">{d.text}</span>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                  {(timeline.hidden > 0 || (timelineExpanded && timeline.total > TIMELINE_COLLAPSE)) && (
                    <button type="button" className="link bt-more" aria-expanded={timelineExpanded} onClick={() => setTimelineExpanded(!timelineExpanded)}>
                      {timelineExpanded ? t('ui.mostrarMenos') : t('ui.verTodo', { n: timeline.total })}
                    </button>
                  )}
                </>
              )}
            </section>
          )}

          {/* Un día en calma no tiene «Hoy», pero lo que viene se puede abrir (y, de tarde, mañana ya está a la vista). */}
          {today && calm && (
            <div className="bt-ahead">
              <ComingDays now={now} early={evening} known={tomorrow} />
            </div>
          )}

          {/* El ofrecimiento de avisarla, al pie: nunca encima de lo que espera su respuesta. */}
          <Standing part="offer" />
        </div>
      </div>
    </div>
  )
}
