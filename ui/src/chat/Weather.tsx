import { useId, type CSSProperties } from 'react'
import { degreesPath, skyStrokes } from '../art/skies.ts'
import { Sketch } from '../art/Sketch.tsx'
import type { WeatherChart } from '../components/chat/visual/types.ts'
import { weatherDays } from '../components/chat/visual/weather.ts'
import { usePlotEnv } from './plot/context.ts'
import { painted } from './plot/Paint.tsx'

/** The band's canvas: as wide as the coldest-to-warmest of all the days, stretched to the room it has. */
const BAND_W = 100
const BAND_H = 10

/**
 * The stretch of a day's degrees, from its low to its high, between the coldest and the warmest of all the days: a
 * wash with its water's edge and its settled pigment (chat/plot/Paint.tsx), on a hairline as long as the whole week.
 * One gradient runs the whole length, from the sea's wash (cold) to the light's (warm), so each day shows the stretch
 * of it its degrees reach: a warmer day is warmer in colour too.
 */
function Band({ from, to }: { from: number; to: number }) {
  const id = `pn-b${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const x0 = Math.round(from * (BAND_W - 4) * 10) / 10 + 2
  const x1 = Math.max(x0 + 6, Math.round(to * (BAND_W - 4) * 10) / 10 + 2)
  const wash = painted(degreesPath(x0, x1), 0x5eda + Math.round(x0 * 31 + x1 * 7))
  return (
    <svg className="pn-band" viewBox={`0 0 ${BAND_W} ${BAND_H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="0" x2={BAND_W} y1="0" y2="0">
          <stop offset="0" className="pn-cold" />
          <stop offset="1" className="pn-warm" />
        </linearGradient>
        {/* Its water's edge, where the pigment gathered: the same colours, deeper (≥ 3:1 against the paper). */}
        <linearGradient id={`${id}r`} gradientUnits="userSpaceOnUse" x1="0" x2={BAND_W} y1="0" y2="0">
          <stop offset="0" className="pn-cold-rim" />
          <stop offset="1" className="pn-warm-rim" />
        </linearGradient>
      </defs>
      <line className="pn-band-track" x1="0" x2={BAND_W} y1={BAND_H / 2} y2={BAND_H / 2} vectorEffect="non-scaling-stroke" />
      <path className="pn-band-body" d={wash.body} fill={`url(#${id})`} stroke={`url(#${id}r)`} vectorEffect="non-scaling-stroke" />
      <path className="pn-band-pool" d={wash.pool} fill={`url(#${id})`} />
    </svg>
  )
}

/*
 * The weather of one to seven days, as a row of small skies drawn by hand (art/skies.ts; styles/piezas-nuevas.css):
 * each day its name, its sky, its high in serif ink and its low in faint ink, and a short note. The first day is
 * larger. The days share their lines (the names, the skies, the degrees), so a name on two lines moves no sky; a
 * weekday has its short name too, for a column too narrow for the whole one. On a narrow column, more than four days
 * become a column of rows under the first, each row with the stretch of its degrees between the coldest and the
 * warmest of all, washed, where there is room to read it as a stretch. The unit is written once, on the first figure.
 * A screen reader hears each day in words (components/chat/visual/weather.ts): the drawing beside it is silent.
 */

export function Weather({ chart, locale }: { chart: WeatherChart; locale: string }) {
  const days = weatherDays(chart, locale)
  const env = usePlotEnv()
  if (!days.length) return null
  const title = chart.title || chart.place
  const sub = chart.subtitle ?? (chart.title && chart.place ? chart.place : undefined)
  return (
    <div className="pn-wrap">
      <figure className="vis-chart pn-weather" data-fresh={env.fresh ? '' : undefined}>
        {(title || sub) && (
          <figcaption>
            {title && <span className="vis-chart-title">{title}</span>}
            {sub && <span className="vis-sub">{sub}</span>}
          </figcaption>
        )}
        <ol className="pn-days" data-n={days.length}>
          {days.map((d, i) => (
            <li key={i} className="pn-day" data-lead={i === 0 ? '' : undefined} style={{ '--i': i } as CSSProperties}>
              <span className="sr">{d.said}</span>
              <span className="pn-day-name" aria-hidden="true">
                <span className="pn-day-word">{d.name}</span>
                {d.short && <span className="pn-day-short">{d.short}</span>}
                {d.when && <small>{d.when}</small>}
              </span>
              <Sketch strokes={skyStrokes(d.sky)} className="pn-sky" />
              <span className="pn-temps" aria-hidden="true">
                {d.shown.high && <span className="pn-high">{d.shown.high}</span>}
                {d.shown.low && <span className="pn-low">{d.shown.low}</span>}
              </span>
              {d.band && (
                <span className="pn-band-cell" aria-hidden="true">
                  <Band from={d.band.from} to={d.band.to} />
                </span>
              )}
              {d.note && (
                <span className="pn-day-note" aria-hidden="true">
                  {d.note}
                </span>
              )}
            </li>
          ))}
        </ol>
      </figure>
    </div>
  )
}
