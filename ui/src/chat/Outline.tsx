import { Fragment, type CSSProperties, type ReactNode } from 'react'
import { OutlineArt } from '../art/OutlineArt.tsx'
import type { OutlineName } from '../art/outline-art.ts'
import { cellText } from '../components/chat/visual/data.ts'
import { trackItems, type TrackItem } from '../components/chat/visual/read.ts'
import type { ComparisonChart, StepsChart, TimelineChart } from '../components/chat/visual/types.ts'
import { t } from '../i18n/index.ts'
import '../styles/outline.css'
import { usePlotEnv } from './plot/context.ts'

/*
 * What is neither a drawn chart nor a table: a plan or a line of time as things in order, and options side by side.
 * Paper and ink, almost no boxes (styles/outline.css): a thread, a brush stroke or a little air set things apart, and
 * the small marks are drawn by hand (art/outline-art.ts). Plain text throughout (React text nodes); what is done, what
 * is under way, what is stuck and the option she is advised to take are each said in words as well as drawn, never by
 * a colour alone.
 */

const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [])

/** Options to choose from, each in its column: what speaks for it, what speaks against it; then what decides. */
export function Compare({ chart, locale }: { chart: ComparisonChart; locale: string }) {
  const { fresh } = usePlotEnv()
  const options = Array.isArray(chart.options) ? chart.options.filter((o) => !!o && typeof o.name === 'string') : []
  const criteria = Array.isArray(chart.criteria) ? chart.criteria.filter((c) => !!c && typeof c.label === 'string' && Array.isArray(c.values)) : []
  // The one she is advised to take (the first, if the model said it of several): a brush stroke under its name, and its name in ink in the heading of the criteria.
  const advised = options.findIndex((o) => o.highlight)
  if (!options.length && !criteria.length) return chart.verdict ? <p className="compare-verdict">{chart.verdict}</p> : null
  return (
    <div className="compare" data-fresh={fresh ? '' : undefined}>
      <ul className="compare-options" data-n={options.length}>
        {options.map((o, i) => {
          const pros = texts(o.pros)
          const cons = texts(o.cons)
          return (
            <li key={i} className={i === advised ? 'chosen' : undefined}>
              <p className="compare-name">
                {o.name}
                {i === advised && <span className="sr"> ({t('visual.recomendada')})</span>}
              </p>
              {o.subtitle && <p className="compare-sub">{o.subtitle}</p>}
              {(pros.length > 0 || cons.length > 0) && (
                <ul className="compare-points">
                  {pros.map((p, k) => (
                    <li key={`p${k}`} className="pro">
                      <OutlineArt name="plus" />
                      <span>
                        <span className="sr">{t('chat.vAFavor')}: </span>
                        {p}
                      </span>
                    </li>
                  ))}
                  {cons.map((c, k) => (
                    <li key={`c${k}`} className="con">
                      <OutlineArt name="minus" />
                      <span>
                        <span className="sr">{t('chat.vEnContra')}: </span>
                        {c}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          )
        })}
      </ul>
      {criteria.length > 0 && (
        // Its rows are grids (styles/outline.css), and WebKit takes the table out of a table whose rows are not rows
        // for the screen reader: each part says what it is.
        <table className="compare-table" role="table" data-n={options.length} style={{ '--n': Math.max(1, options.length) } as CSSProperties} aria-label={chart.title || t('chat.tablaDeDatos')}>
          <thead role="rowgroup">
            <tr role="row">
              {/* The corner, for the ear alone: the column of labels, so the columns of values keep their own names. */}
              <td role="cell" className="sr" />
              {options.map((o, i) => (
                <th key={i} scope="col" role="columnheader" className={i === advised ? 'chosen' : undefined}>
                  {o.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {criteria.map((c, i) => (
              <tr key={i} role="row">
                <th scope="row" role="rowheader">
                  {c.label}
                </th>
                {options.map((_, j) => (
                  <td key={j} role="cell">
                    {cellText(c.values[j] ?? null, undefined, locale)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {chart.verdict && <p className="compare-verdict">{chart.verdict}</p>}
    </div>
  )
}

/** The mark a stop wears, from what is known of it. */
function lookOf(it: TrackItem, timeline: boolean, judged: boolean): OutlineName {
  if (it.state === 'done') return 'done'
  if (it.state === 'blocked') return 'blocked'
  if (it.state === 'doing') return 'doing'
  // A line of time with nothing marked done has no «to do»: what is of today, or of this month, is the one that asks for her hand.
  if (timeline && it.current) return 'doing'
  return judged ? 'todo' : 'plain'
}

/**
 * A plan's steps or a timeline's events, one under another on a thread, in the hand of the Bitácora's day: the
 * margin (the figure of a numbered plan; the date of a line of time, «hoy» for today), the thread with a drawn mark
 * on it, and the words. What is done has its tick; what is under way carries the light, the only lamp in the piece,
 * with a quiet «ahora»; what is still to do is an empty ring; what is stuck says so and why. A list that says nothing
 * about what is done has plain dots, not rings: a recipe is not a list of boxes to tick.
 *
 * `across`: a slide's «track», which runs left to right when all of its stops fit in one line of the box it stands in
 * (styles/deck.css, which measures it); otherwise it is this same thread, one stop under another.
 */
export function Track({ chart, locale, now, across = false }: { chart: StepsChart | TimelineChart; locale: string; now?: Date; across?: boolean }) {
  const { fresh } = usePlotEnv()
  const items = trackItems(chart, locale, now)
  const timeline = chart.type === 'timeline'
  const numbered = chart.type === 'steps' && chart.style !== 'checklist'
  const judged = items.some((it) => it.state)
  const side = (it: TrackItem) => (numbered ? it.mark : it.today ? t('fmt.hoy') : it.when)
  const hasSide = items.some((it) => side(it))
  if (!items.length) return null
  return (
    <ol
      className="track"
      data-side={hasSide ? (numbered ? 'number' : 'date') : 'none'}
      data-fresh={fresh ? '' : undefined}
      data-across={across ? '' : undefined}
      data-n={across ? items.length : undefined}
    >
      {items.map((it, i) => {
        const look = lookOf(it, timeline, judged)
        // A numbered plan keeps its figures in the margin: its dates, if it has any, go under the step.
        const inline = numbered ? (it.today ? t('fmt.hoy') : it.when) : undefined
        const bits: ReactNode[] = []
        if (it.state === 'blocked') bits.push(<span key="w" className="track-why">{t('chat.vBloqueado')}</span>)
        if (inline) bits.push(<span key="d">{inline}</span>)
        if (it.detail) bits.push(<span key="t">{it.detail}</span>)
        const margin = side(it)
        return (
          <li key={i} data-state={look} data-today={it.today ? '' : undefined} data-current={it.current ? '' : undefined} data-walked={look === 'done' ? '' : undefined} style={{ '--i': i } as CSSProperties}>
            {hasSide && (
              <span className="track-side" data-dated={it.dated && !numbered ? '' : undefined}>
                {margin}
              </span>
            )}
            <span className="track-spine" aria-hidden="true">
              <OutlineArt name={look} write={fresh} />
            </span>
            <div className="track-words">
              <p className="track-title">
                {it.title}
                {/* What is done is said by its mark, and in words for the ear; what is under way, in both. */}
                {it.state === 'done' && <span className="sr"> {t('chat.vHecho')}</span>}
                {it.state === 'doing' && (
                  <>
                    <span className="track-now" aria-hidden="true">
                      {t('fmt.ahora')}
                    </span>
                    <span className="sr"> {t('chat.vEnCurso')}</span>
                  </>
                )}
              </p>
              {bits.length > 0 && (
                <p className="track-sub">
                  {bits.map((b, k) => (
                    <Fragment key={k}>
                      {k > 0 && <span aria-hidden="true"> · </span>}
                      {b}
                    </Fragment>
                  ))}
                </p>
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}
