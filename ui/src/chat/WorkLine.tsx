import { memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { turnSurface } from '../api/live-preview.ts'
import { useStore } from '../api/store.ts'
import { takenSurface, turnLive } from '../components/chat/live.ts'
import type { StretchView } from '../components/chat/thread.ts'
import { heardDone, noteLine, showsClock, showsCount } from '../components/chat/turn.ts'
import { burstLine, entryState, lineEvents, liveLine, OWED, progressTrail, progressView, rowLine, rowNote, rowWhy, stepRows, stepTook, thinkingWords, TROUBLED, UNSURE, workEntries, workGlance, workRows, workSummary, type LineNow, type ProgressView, type WorkEntry } from '../components/chat/work.ts'
import { pendingHandoff, type StepState, type ToolName } from '../components/chat/steps.ts'
import { stepKind } from '../components/chat/step-kind.ts'
import { elapsed } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { ActionArt } from '../art/ActionArt.tsx'
import { StepArt } from '../art/StepArt.tsx'
import { actionKind } from '../components/chat/action-art.ts'
import { Icon } from '../ui/Icon.tsx'
import { FollowContext } from './follow.ts'
import { useLiveShown, useNow, useSteady } from './hooks.ts'
import { LiveView } from './Live.tsx'

/*
 * What Faro is doing in a turn, so that a glance is enough. Three things, never drawn alike:
 *
 *   Progress — while it works: each thing it does is a line of its own, in the order it happened, on its small tile.
 *     The one under way paints itself there, moving (art/ActionArt.tsx: a boat while it browses, a page turning while
 *     it reads…), with a thread of light running under its words; the ones done keep their small drawing and a tick.
 *     Between steps, a line under them says what it is doing in its head («Pensando», «Preparando la respuesta»),
 *     with the light going over the words and how long it has been.
 *   A result — when it is done: the lines fold into one, the kinds of thing it did as small drawings and one sentence
 *     in its own voice («Busqué «precio del oro» y leí kitco.com»). What did not come out is never folded away inside
 *     that sentence: each such step has a line of its own under it, in the warning ink, with why.
 *   Her yes — a step that waits for her is drawn in the lamp's gold and points at its card, which is the only thing
 *     with buttons (ui/PermissionCard.tsx, ui/AskCard.tsx).
 *
 * A tap on the line opens every step, in order, with what each acted on and how long it took. While it works in its
 * browser or in an app of the Mac, the picture of what it is doing there shows by itself under the line
 * (chat/Live.tsx), and folds away as soon as Faro goes on to something else.
 *
 * What a line may claim is decided in components/chat (steps.ts, work.ts), not here: a step that was blocked, could
 * not be confirmed, failed, or only asked her permission is never drawn as done.
 */

/**
 * A step's mark at the end of its line: done, waiting for her, not confirmed, did not come out, not done. Under way it
 * has none: its tile and its thread of light say so.
 */
function StateMark({ state }: { state: StepState }) {
  if (state === 'done') return <Icon name="check" size={12} className="ws-mark ok" />
  if (OWED.has(state)) return <span className="ws-mark owed" aria-hidden="true" />
  if (UNSURE.has(state)) return <span className="ws-mark unsure" aria-hidden="true" />
  if (TROUBLED.has(state))
    return (
      <span className="ws-mark off" aria-hidden="true">
        !
      </span>
    )
  if (state === 'running') return <span className="ws-mark" aria-hidden="true" />
  return <span className="ws-mark dropped" aria-hidden="true" />
}

const tone = (state: StepState) => (TROUBLED.has(state) ? 'off' : OWED.has(state) ? 'owed' : UNSURE.has(state) ? 'unsure' : state === 'running' ? 'now' : state === 'declined' || state === 'stopped' ? 'dropped' : 'ok')

/** Words with the light going over them letter by letter (styles/chat.css `.wave`); a screen reader hears them whole. */
function Wave({ text }: { text: string }) {
  return (
    <>
      <span className="sr">{text}</span>
      <span className="wave" aria-hidden="true">
        {Array.from(text).map((c, i) => (
          <span key={i} style={{ '--i': i } as CSSProperties}>
            {c}
          </span>
        ))}
      </span>
    </>
  )
}

/**
 * One line of the list: something it said on the way, or a step (a run of the same step, as one line that counts
 * them). `why`: a step that did not come out says its reason; `took`: a step alone says how long it took.
 */
const EntryItem = memo(function EntryItem({ entry, detail = false }: { entry: WorkEntry; detail?: boolean }) {
  if ('note' in entry) return <li className="ws aside">{noteLine(entry.note.text, 200)}</li>
  const rows = entry.rows
  const row = rows[rows.length - 1]!
  const state = entryState(rows)
  // A step that did not come out says what it was trying to do, then why.
  const text = rows.length > 1 ? burstLine(rows) : (row.tried ?? rowLine(row))
  const why = rowWhy(row)
  const note = why ?? rowNote(row)
  const took = detail && rows.length === 1 ? stepTook(row) : undefined
  const step = { name: row.step.name, icon: row.view.icon }
  return (
    <li className={`ws ${tone(state)}`} data-state={state}>
      {/* Its tile: the step under way paints itself there, moving; any other keeps its small drawing. */}
      <span className="ws-art" aria-hidden="true">
        {state === 'running' ? <ActionArt kind={actionKind(step)} /> : <StepArt kind={stepKind(step)} />}
      </span>
      <span className="ws-body">
        {row.view.href && state === 'done' && rows.length === 1 ? (
          <a href={row.view.href} target="_blank" rel="noopener noreferrer">
            {text}
          </a>
        ) : (
          <span className={row.view.mono ? 'mono' : undefined}>{text}</span>
        )}
        {/* What did not come out says why on a line of its own, under what it tried; anything else, after a dot. */}
        {note && (TROUBLED.has(state) ? <span className="ws-why">{note}</span> : <span className="ws-note"> · {note}</span>)}
        {took !== undefined && <span className="ws-took"> · {elapsed(took)}</span>}
        {state === 'running' && <span className="ws-bar" aria-hidden="true" />}
      </span>
      <StateMark state={state} />
    </li>
  )
})

const ProgressDrawer = memo(function ProgressDrawer({ pv, working, hasSteps }: { pv: ProgressView; working: boolean; hasSteps: boolean }) {
  const showDone = !hasSteps && pv.done.length > 0
  const showGoal = (working || !hasSteps) && Boolean(pv.goal || pv.round > 1)
  return (
    <div className={`work-progress selectable${hasSteps ? ' has-steps' : ''}`} role="group" aria-label={t('chat.progresoObjetivo')}>
      {showGoal && (
        <div className="work-progress-head">
          {pv.goal && <p className="work-progress-goal">{pv.goal}</p>}
          {pv.round > 1 && <span className="work-progress-round">{t('chat.progresoRonda', { n: pv.round })}</span>}
        </div>
      )}
      {pv.lastVerified && (
        <p className="work-progress-verified">
          <Icon name="check" size={12} className="work-progress-icon" />
          <span className="work-progress-label">{t('chat.progresoVerificado')}</span>
          <span>{pv.lastVerified}</span>
        </p>
      )}
      {working && pv.currentStep && (
        <p className="work-progress-now">
          <span className="work-dot" aria-hidden="true" />
          <span className="work-progress-label">{t('chat.progresoActual')}</span>
          <span>{pv.currentStep}</span>
        </p>
      )}
      {(showDone || pv.pending.length > 0) && (
        <div className="work-progress-lists">
          {showDone && (
            <div className="work-progress-group">
              <p className="work-progress-kicker">{t('chat.progresoHecho')}</p>
              <ul className="work-progress-items done-items">
                {pv.done.map((item, idx) => (
                  <li key={`d:${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {pv.pending.length > 0 && (
            <div className="work-progress-group">
              <p className="work-progress-kicker">{t('chat.progresoPendiente')}</p>
              <ul className="work-progress-items pending-items">
                {pv.pending.map((item, idx) => (
                  <li key={`p:${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
})

/** How many failures are said without opening, once it is done. */
const PEEK = 3
/** How many of its lines stay in sight while it works: the newest, the ones before behind one tap. */
const ROWS = 5

export const WorkLine = memo(function WorkLine({
  conversationId,
  view,
  live,
  isLast = false,
  waiting = false,
  retries = 0,
  lastAt,
  names,
}: {
  conversationId: string
  view: StretchView
  /** The run is under way and this is its stretch. */
  live: boolean
  /** The last turn in the conversation: keeps its persisted TaskProgress inspectable once the run ends. */
  isLast?: boolean
  /** A permission of hers is pending on this turn. */
  waiting?: boolean
  /** How many times in a row the model was asked again. */
  retries?: number
  /** When the last thing happened in the reply in flight (ms). */
  lastAt?: number
  names: Map<string, ToolName>
}) {
  const id = useId()
  const follow = useContext(FollowContext)
  const [open, setOpen] = useState(false)
  const asked = useStore((s) => (waiting ? s.approvals.filter((a) => a.conversationId === conversationId).map((a) => a.tool) : [])).join(',')
  const since = useStore((s) => (live ? s.runStarts[conversationId] : undefined))
  const progress = useStore((s) => (live || isLast ? s.taskProgress?.[conversationId] : undefined))
  // Streaming answer text does not change any saved step. Keys reflect only the draft's actual tool names and
  // interleaved notes, so a long turn's arguments are not parsed again on every animation frame.
  const toolsKey = (view.inFlight?.toolCalls ?? []).map((c) => c.name).join('\0')
  const notesKey = JSON.stringify(view.reading.notes)
  const liveTools = useMemo(() => toolsKey ? toolsKey.split('\0') : [], [toolsKey])
  const rows = useMemo(() => stepRows({ conversationId, messages: view.saved, liveTools, live, waiting, asked: asked ? asked.split(',') : [], names }), [conversationId, view.saved, liveTools, live, waiting, asked, names])
  const events = useMemo(() => lineEvents(view.messages, rows, view.reading.notes), [view.saved, rows, notesKey])
  const entries = useMemo(() => workEntries(events), [events])
  const glance = useMemo(() => workGlance(rows), [rows])
  const summary = useMemo(() => workSummary(view.saved, { live, liveTools }), [view.saved, live, liveTools])
  const pv = useMemo(() => progressView(progress), [progress])
  // At work: a step is under way or waits on her, or there are no words of the answer yet. Once the answer is being
  // written (or is written and the run has not said «done» yet) the line already says what was done: it does not
  // wake up again for the moment between the last word and the end of the run.
  const working = live && (waiting || rows.some((r) => r.state === 'running' || r.state === 'waiting') || !view.reading.answer.trim())
  const retrying = working && retries > 0 && !rows.some((r) => r.state === 'running' || r.state === 'waiting')
  // Where it is working right now (its browser, the Mac), if anywhere that can be looked at: its picture goes
  // under the line while it is, and folds away once it is not (components/chat/live.ts says when and how).
  const handoff = useStore((s) => live && !!pendingHandoff(s, conversationId))
  const taken = useStore((s) => (live ? takenSurface(s, conversationId) : undefined))
  const surface = useLiveShown(turnLive({ live, surface: live ? turnSurface(rows, !working) : undefined, handoff, taken }), live, handoff)
  const now = useNow(working)
  // For a screen reader: while the run is under way the region says the step; when it ends it says so, with the first
  // words of the answer. The region stays in the page between the two, so that what it says is heard.
  const wasLive = useRef(false)
  if (live) wasLive.current = true
  const [heard, setHeard] = useState('')
  const stopped = view.stopped
  const answer = view.reading.answer
  useEffect(() => {
    if (live) {
      setHeard('')
      return
    }
    if (!wasLive.current) return
    wasLive.current = false
    setHeard(heardDone(stopped ? t('chat.lineStopped') : t('chat.faroRespondio'), answer))
  }, [live])
  // How long nothing has happened in the reply: what it says between steps follows it.
  const quiet = now - Math.max(lastAt ?? 0, since ?? 0)
  const long = working && quiet > 20_000 && (lastAt ?? since) !== undefined
  const wanted = useMemo<LineNow>(() => {
    if (working) return liveLine(events, { retries, waiting, long, progress })
    if (view.stopped) return { key: 'stopped', text: `${t('chat.lineStopped')}${summary.count ? ` · ${t('chat.nPasos', { n: summary.count })}` : ''}`, state: 'stopped' }
    if (!summary.text && pv?.hasDetails && pv.lastVerified) return { key: 'verified', text: pv.lastVerified, state: 'done' }
    return { key: 'sum', text: summary.text, state: 'done' }
  }, [working, events, retries, waiting, long, progress, view.stopped, summary, pv])
  const line = useSteady(wanted, working ? 700 : 0)

  // The picture going away (its browser closed, it left the Mac) is not kept a place for either: the page comes
  // down as it folds, instead of staying up over a blank until the work is over.
  const pictured = !!surface && surface.foldSince === undefined
  useLayoutEffect(() => (pictured ? () => follow?.release() : undefined), [pictured, follow])

  if (!working && !line.text && !surface) return null
  const canOpen = events.length > 0 || !!pv?.hasDetails
  const shown = open && canOpen
  const held = line.state === 'waiting'
  // A step under way is a line of its own: the line under the list only speaks between steps (or, with every step
  // open, to fold them again).
  const stepNow = working && rows.some((r) => r.state === 'running')
  // Between steps it says what it is doing in its head, unless there is more to say: her yes it waits for, the model
  // asked again, or the step its own progress says it is on.
  const told = !working || held || retrying || stepNow || line.state === 'running'
  const words = told ? line.text : thinkingWords(quiet, rows.length > 0)
  const clock = working && !held && since !== undefined && showsClock(now - since)
  const trailCount = working ? (held ? '' : progressTrail(pv, rows.length, showsCount(rows.length))) : summary.count >= 2 && !view.stopped ? t('chat.nPasos', { n: summary.count }) : ''
  // While it works, its lines so far (the newest; the ones before behind a tap). Once done they fold into the line,
  // and only what did not come out stays in sight under it.
  const list = working && !shown ? workRows(entries, ROWS) : undefined
  const failed = !working && !shown ? glance.troubles.slice(0, PEEK) : []
  const toggle = () => {
    // Opening the steps of something already said must not drag the page: the end is let go of first.
    if (!live) follow?.letGo()
    // Folding them is hers: the page comes down over them now, at work or not (chat/follow.ts).
    else if (open) follow?.release()
    setOpen(!open)
  }
  return (
    <div className={`work${working ? ' live' : ''}${retrying ? ' retrying' : ''}${shown ? ' open' : ''}${held ? ' held' : ''}${!working && glance.troubles.length ? ' trouble' : ''}${!working && view.stopped ? ' stopped' : ''}`}>
      {list && list.shown.length > 0 && (
        <ol className="work-rows" aria-label={t('chat.loUltimoQueHizo')}>
          {list.earlier > 0 && (
            <li className="ws earlier">
              <button type="button" className="ws-earlier" onClick={toggle} aria-controls={id}>
                {t('chat.pasosAntes', { n: list.earlier })}
              </button>
            </li>
          )}
          {list.shown.map((entry) => (
            <EntryItem key={entry.key} entry={entry} />
          ))}
        </ol>
      )}
      {(working ? !stepNow || shown : !!line.text) && (
        <button type="button" className="work-line" data-work-toggle="" onClick={toggle} disabled={!canOpen} aria-expanded={canOpen ? open : undefined} aria-controls={canOpen ? id : undefined} title={canOpen ? (open ? t('chat.ocultarPasos') : t('chat.verPasos')) : undefined}>
          <span className="work-mark" aria-hidden="true">
            {held ? (
              <span className="work-ring" />
            ) : working ? (
              <span className="work-art-wrap">
                <ActionArt kind="think" />
              </span>
            ) : glance.kinds.length ? (
              <span className="work-kinds" data-n={glance.kinds.length}>
                {glance.kinds.map((kind) => (
                  <StepArt key={kind} kind={kind} />
                ))}
              </span>
            ) : (
              <span className="work-dot" />
            )}
          </span>
          <span key={line.key} className="work-text">
            {working && !held ? <Wave text={words} /> : words}
            {told && line.note && <span className="work-note"> · {line.note}</span>}
            {/* Done, how many steps it took is the end of its sentence; at work it stands apart (the line is cut, the count is not). */}
            {!working && trailCount && <span className="work-trail"> · {trailCount}</span>}
          </span>
          {working && (trailCount || clock) && (
            <span className="work-trail" aria-hidden="true">
              {trailCount}
              {trailCount && clock ? ' · ' : ''}
              {clock ? elapsed(now - since!) : ''}
            </span>
          )}
          {canOpen && <Icon name="chevron" size={13} className="chev" />}
        </button>
      )}
      {(live || heard || wasLive.current) && (
        <span className="sr" role="status" aria-live="polite">
          {working ? line.text : heard}
        </span>
      )}
      {surface && (
        <div className={`live-fold${surface.foldSince !== undefined ? ' away' : ''}`}>
          <LiveView conversationId={conversationId} surface={surface.surface} />
        </div>
      )}
      {failed.length > 0 && (
        <ul className="work-peek work-failed selectable" aria-label={t('chat.loQueNoSalio')}>
          {failed.map((row) => (
            <EntryItem key={row.step.id} entry={{ key: row.step.id, rows: [row] }} />
          ))}
          {glance.troubles.length > failed.length && <li className="ws earlier">{t('chat.noSalieronN', { n: glance.troubles.length - failed.length })}</li>}
        </ul>
      )}
      {shown && (() => {
        const hasSteps = events.length > 0
        const showProgress = Boolean(
          pv?.hasDetails &&
            (working
              ? pv.goal || pv.currentStep || pv.lastVerified || pv.pending.length > 0 || (!hasSteps && pv.done.length > 0)
              : pv.lastVerified || pv.pending.length > 0 || (!hasSteps && (pv.goal || pv.done.length > 0))),
        )
        return (
          <div id={id} className="work-open">
            {showProgress && pv && <ProgressDrawer pv={pv} working={working} hasSteps={hasSteps} />}
            {hasSteps && (
              <ol className="work-steps selectable">
                {entries.map((entry) => (
                  <EntryItem key={entry.key} entry={entry} detail />
                ))}
              </ol>
            )}
          </div>
        )
      })()}
    </div>
  )
})
