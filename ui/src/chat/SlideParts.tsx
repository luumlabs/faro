import { useId, type CSSProperties } from 'react'
import { areaPaths, toneWash, type WashName } from '../art/slide-art.ts'
import { Wash } from '../art/Wash.tsx'
import { deltaText, deltaTone, kpiValue } from '../components/chat/visual/data.ts'
import { slideSeed, trendArea } from '../components/chat/visual/deck.ts'
import { boldParts, bulletLines } from '../components/chat/visual/read.ts'
import type { SlideCard, SlideColumn, SlideMetric, Tone, VersusSide } from '../components/chat/visual/types.ts'
import { t } from '../i18n/index.ts'
import { Blot, SlideMark } from './SlideArt.tsx'

/*
 * The parts a slide is made of (chat/Slides.tsx lays them out; styles/deck.css dresses them; art/slide-art.ts is the
 * hand that draws their marks): a line with its bold words, points, a word set apart on its wash, the figures with
 * their small painted trend, the agenda as a thread, the two sides of a comparison, and the cards of a menu. A plan's
 * steps are the board's own (chat/Outline.tsx). None of them is a box: a hairline, a brush of wash, a blot under a
 * word, or air, tells one thing from another.
 */

/** A line of a slide: plain text, with its **bold** runs set in bold. */
export function Line({ text }: { text: string }) {
  return (
    <>
      {boldParts(text).map((p, i) => (p.bold ? <strong key={i}>{p.text}</strong> : p.text))}
    </>
  )
}

export function Bullets({ bullets }: { bullets: unknown }) {
  const lines = bulletLines(bullets)
  if (!lines.length) return null
  return (
    <ul className="vis-bullets">
      {lines.map((l, i) => (
        // `--i`: its place, for the points that arrive one by one on a slide seen large (deck.css).
        <li key={i} className={l.depth ? 'sub' : undefined} style={{ '--i': i } as CSSProperties}>
          <Line text={l.text} />
        </li>
      ))}
    </ul>
  )
}

/**
 * A word set apart (a badge, a kicker, a step's state): in serif italics, on the wash its tone asks for. Never a pill, a
 * chip or a capital: the word stays in ink and the wash is only what is under it.
 */
export function Tag({ children, wash, className }: { children: string; wash?: WashName; className?: string }) {
  return (
    <span className={className ? `slide-tag ${className}` : 'slide-tag'}>
      <Blot wash={wash} seed={slideSeed(children)} />
      <span className="slide-tag-word">{children}</span>
    </span>
  )
}

/**
 * The line above a title (a cover's, a callout's): a word in serif italics. A callout's is `washed`: on the wash of its
 * tone, or on sand when it has none, so that what asks for a look is seen to.
 */
export function Kicker({ children, tone, washed = false }: { children: string; tone?: Tone; washed?: boolean }) {
  return (
    <p className="slide-kicker">
      <Tag wash={washed ? (toneWash(tone) ?? 'sand') : undefined}>{children}</Tag>
    </p>
  )
}

/** The box of a figure's trend: 3.2 to 1, drawn at this size and never stretched (styles/deck.css sizes it in the same ratio). */
const TREND = { w: 96, h: 30 } as const

/**
 * The small line of a figure, painted: the water under it with its rim and the pigment that settled low in it, the line
 * in ink and the dot where it ends. The water thins out at its two ends (a brush: the same stops as `--brush`, drawn
 * inside the drawing because a CSS mask on an SVG element is not reliable in WebKit), so it has no hard edge where the
 * line begins. Nothing without two numbers.
 */
function Trend({ metric, line, locale }: { metric: SlideMetric; line: NonNullable<ReturnType<typeof trendArea>>; locale: string }) {
  const fade = useId().replace(/[^a-zA-Z0-9]/g, '')
  const water = areaPaths(line.area, slideSeed(metric.label), line.base, TREND.w)
  const words = t('visual.tendencia', { first: kpiValue({ ...metric, value: line.from }, locale), last: kpiValue({ ...metric, value: line.to }, locale) })
  return (
    <svg className="slide-trend" viewBox={`0 0 ${TREND.w} ${TREND.h}`} role="img" aria-label={words} focusable="false">
      {water ? (
        <>
          <defs>
            <linearGradient id={`${fade}g`} x1="0" x2="1" y1="0" y2="0">
              <stop offset="0" stopColor="#fff" stopOpacity="0" />
              <stop offset="0.2" stopColor="#fff" />
              <stop offset="0.94" stopColor="#fff" />
              <stop offset="1" stopColor="#fff" stopOpacity="0.4" />
            </linearGradient>
            <mask id={`${fade}m`} maskUnits="userSpaceOnUse" x="0" y="0" width={TREND.w} height={TREND.h}>
              <rect width={TREND.w} height={TREND.h} fill={`url(#${fade}g)`} />
            </mask>
          </defs>
          <g className="t-wash" mask={`url(#${fade}m)`}>
            <path className="t-body" d={water.body} />
            <path className="t-pool" d={water.pool} />
          </g>
        </>
      ) : (
        <path className="t-area" d={line.area} />
      )}
      <path className="t-line" d={line.d} />
      <circle className="t-end" cx={line.end.x} cy={line.end.y} r="2.1" />
    </svg>
  )
}

/**
 * Figures: each a large serif number with its label under it and, when it has them, its change and its painted trend
 * after the label. No boxes: on a wide sheet they stand side by side with air between them, on a narrow one one under
 * the other with a hairline. Every figure of a line has the same rows (deck.css): a change that one has and another
 * does not is room under the label, never a label pushed down.
 */
export function Figures({ metrics, locale, compact = false }: { metrics: unknown; locale: string; compact?: boolean }) {
  const list = Array.isArray(metrics) ? (metrics as SlideMetric[]).filter((m) => !!m && typeof m === 'object' && (typeof m.value === 'number' || typeof m.value === 'string')) : []
  if (!list.length) return null
  return (
    <dl className={compact ? 'slide-figures compact' : 'slide-figures'} data-n={Math.min(list.length, 4)}>
      {list.map((m, i) => {
        // `data-trend`: it has its small line, which on a narrow sheet stands at the side and takes room from the words.
        const line = trendArea(m.trend, TREND.w, TREND.h)
        return (
          <div key={i} className="slide-figure" data-trend={line ? '' : undefined} style={{ '--i': i } as CSSProperties}>
            <dt>{typeof m.label === 'string' ? m.label : ''}</dt>
            <dd className="slide-figure-v">
              <span className="slide-figure-value">{kpiValue(m, locale)}</span>
            </dd>
            {m.delta !== undefined && (
              <dd className="slide-figure-change">
                <small className={deltaTone(m)}>{deltaText(m, locale)}</small>
              </dd>
            )}
            {line && <Trend metric={m} line={line} locale={locale} />}
          </div>
        )
      })}
    </dl>
  )
}

/** The agenda as a thread: a dot for each point, the one she is at lit and the ones behind her quiet. */
export function Agenda({ items, current }: { items: unknown; current?: number }) {
  const list = Array.isArray(items) ? items : []
  const at = typeof current === 'number' ? current : -1
  return (
    <ol className="slide-agenda">
      {list.map((it, i) => (
        // Where she is: a lit dot and a brush of light under it, not a colour.
        <li key={i} aria-current={at === i ? 'step' : undefined} data-where={at < 0 ? 'plain' : i < at ? 'past' : i === at ? 'here' : 'next'} style={{ '--i': i } as CSSProperties}>
          <SlideMark name={at === i ? 'here' : at < 0 || i < at ? 'past' : 'next'} />
          <span className="slide-agenda-text">{typeof it === 'string' ? it : ''}</span>
        </li>
      ))}
    </ol>
  )
}

/** One side of a comparison: its badge, its name, its figure and its points. The one that is recommended sits on a wash of light. */
export function VersusPanel({ side, index }: { side: VersusSide | undefined; index: number }) {
  if (!side) return null
  return (
    <section className={side.highlight ? 'slide-versus-side highlight' : 'slide-versus-side'} style={{ '--i': index } as CSSProperties}>
      {side.highlight && <Wash scene="still" seed={slideSeed(side.heading)} className="slide-versus-wash" />}
      {side.badge && (
        <p className="slide-versus-badge">
          <Tag>{side.badge}</Tag>
        </p>
      )}
      <h4 className="slide-versus-head">{side.heading}</h4>
      {side.metric && <p className="slide-versus-metric">{side.metric}</p>}
      {side.text && (
        <p className="slide-versus-text">
          <Line text={side.text} />
        </p>
      )}
      <Bullets bullets={side.bullets} />
    </section>
  )
}

/** The cards of a menu: a name and its figure on one line, what it is under it, and a hairline between one and the next. */
export function Cards({ items, locale }: { items: SlideCard[]; locale: string }) {
  return (
    <ul className="slide-cards" data-n={items.length}>
      {items.map((c, i) => {
        // A tone is a wash under its badge, or, without one, a brush of it under the name.
        const wash = toneWash(c.tone as Tone | undefined)
        return (
          <li key={i} className="slide-card" data-tone={c.tone ?? 'neutral'} style={{ '--i': i } as CSSProperties}>
            {c.badge && (
              <p className="slide-card-badge">
                <Tag wash={wash}>{c.badge}</Tag>
              </p>
            )}
            <div className="slide-card-head">
              <h4 className="slide-card-title" data-wash={c.badge ? undefined : wash}>
                {c.title}
              </h4>
              {(typeof c.value === 'number' || typeof c.value === 'string') && <span className="slide-card-val">{kpiValue({ value: c.value }, locale)}</span>}
            </div>
            {c.subtitle && <p className="slide-card-sub">{c.subtitle}</p>}
            {c.detail && (
              <p className="slide-card-detail">
                <Line text={c.detail} />
              </p>
            )}
            {Array.isArray(c.bullets) && c.bullets.length > 0 && <Bullets bullets={c.bullets} />}
          </li>
        )
      })}
    </ul>
  )
}

/** One column of a two-column slide: its heading with a brush under it, its text and its points. */
export function Column({ column }: { column: SlideColumn | undefined }) {
  if (!column) return null
  return (
    <div>
      {column.heading && <p className="slide-heading">{column.heading}</p>}
      {column.text && (
        <p>
          <Line text={column.text} />
        </p>
      )}
      <Bullets bullets={column.bullets} />
    </div>
  )
}
