import type { CSSProperties } from 'react'
import { stopStrokes } from '../art/blot.ts'
import { Sketch } from '../art/Sketch.tsx'
import { wayStrokes } from '../art/ways.ts'
import { textWidth } from '../components/chat/visual/geometry.ts'
import { routeStops, runsAcross } from '../components/chat/visual/route.ts'
import type { RouteChart } from '../components/chat/visual/types.ts'
import { usePlotEnv } from './plot/context.ts'

/*
 * A journey in stops (styles/piezas-nuevas.css), in the hand of the Bitácora's day (styles/bitacora.css `.day`): a
 * line of ink goes down the page with a dot at each stop; the time in the margin, the stop's name in sans and its
 * place small. Between two stops, beside the line, the way of going drawn by hand (art/ways.ts: the house's car,
 * plane and train, and a walk, a bus, a boat and a bike in the same hand) with how long it takes; over the air or the
 * sea the line is broken. The first and the last stop are a little stronger: a dot of ink on a small wash, of the sea
 * where it leaves and of the light where it arrives (art/blot.ts). On a wide column, a journey of a few stops with
 * nothing more to say than their names and places runs across the page instead: the ways and how long they take over
 * the line, the times just above its dots. A screen reader hears each way of going in words
 * (components/chat/visual/route.ts).
 */

/** How wide a time is written in the margin (13 px, its figures tabular: each as wide as a «0»), with a little to spare. */
const timeWidth = (s: string) => Math.ceil([...s].reduce((w, ch) => w + (/\d/.test(ch) ? 0.58 * 13 : textWidth(ch, 13)), 0) / 0.96) + 2

export function Route({ chart }: { chart: RouteChart }) {
  const stops = routeStops(chart)
  const env = usePlotEnv()
  if (stops.length < 2) return null
  const timed = stops.some((s) => s.time)
  // Across the page, the rows above the line are only there for what fills them: the ways and how long, then the times.
  const ways = stops.some((s) => s.leg?.by)
  const takes = stops.some((s) => s.leg?.duration)
  // The margin of times is as wide as the widest of them (a 12-hour clock's «10:20 p. m.» takes more than «22:20»): a
  // time is never split over two lines (styles/piezas-nuevas.css caps it, and only a long phrase wraps).
  const widest = Math.max(0, ...stops.map((s) => (s.time ? timeWidth(s.time) : 0)))
  return (
    <div className="pn-wrap">
      <figure className="vis-chart pn-route" data-fresh={env.fresh ? '' : undefined}>
        {(chart.title || chart.subtitle) && (
          <figcaption>
            {chart.title && <span className="vis-chart-title">{chart.title}</span>}
            {chart.subtitle && <span className="vis-sub">{chart.subtitle}</span>}
          </figcaption>
        )}
        <ol
          className="pn-stops"
          data-n={stops.length}
          data-across={runsAcross(stops) ? '' : undefined}
          data-timed={timed ? '' : undefined}
          data-ways={ways ? '' : undefined}
          data-takes={takes ? '' : undefined}
          style={timed ? ({ '--pn-time-need': `${widest}px` } as CSSProperties) : undefined}
        >
          {stops.map((s, i) => (
            <li key={i} className="pn-stop" data-end={s.end ? '' : undefined} data-by={s.leg?.by} style={{ '--i': i } as CSSProperties}>
              {timed && <span className="pn-stop-time">{s.time}</span>}
              {s.end && <Sketch strokes={stopStrokes(i === 0 ? 'sea' : 'light', s.title)} className="pn-stop-wash" />}
              <span className="pn-stop-dot" aria-hidden="true" />
              <span className="pn-stop-words">
                <span className="pn-stop-title">{s.title}</span>
                {s.place && <span className="pn-stop-place">{s.place}</span>}
                {s.detail && <span className="pn-stop-detail">{s.detail}</span>}
              </span>
              {s.leg && (
                <span className="pn-leg">
                  <span className="sr">{s.leg.said}</span>
                  {s.leg.by && <Sketch strokes={wayStrokes(s.leg.by)} className="pn-way" />}
                  {s.leg.duration && (
                    <span className="pn-leg-time" aria-hidden="true">
                      {s.leg.duration}
                    </span>
                  )}
                </span>
              )}
            </li>
          ))}
        </ol>
      </figure>
    </div>
  )
}
