import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { O, ring, rot, seedOf, shake } from '../../art/marks-data.ts'
import { HAND, paintShape, paints } from '../../art/paint-data.ts'
import { calTone, dayLines, RING_AIR, type AgendaCalendarLayout, type CalendarLayout, type CalendarRow, type DayHead, type MonthCalendarLayout, type WeekCalendarLayout } from '../../components/chat/visual/calendar.ts'
import { textWidth } from '../../components/chat/visual/geometry.ts'
import type { Exploring } from '../../components/explore/state.ts'
import { tone } from './tone.ts'

/*
 * The calendar, drawn (`month`, `week`, `agenda`: components/chat/visual/calendar.ts): paper and ink, almost no boxes.
 *
 * A day is a line of hours, as in the Bitácora: the hour on the right of a narrow column, a thread of ink going down
 * (where a day has several things for it to join) and a small drop of paint for each thing, in the tone of the thing;
 * the title in sans, the place in small under it. Days are headed by their name in serif and separated by air; a day
 * with nothing keeps its name, faint. Today is marked by the light, and only today, the same way in the month, the week
 * and the agenda: a hand-drawn ring in the light round its number, over a small wash of it (the ring a line of time and
 * a plan give what is now). The month is a sheet with a hairline between its weeks, and a blot of paint for each
 * thing, set right after its day's number.
 *
 * The blots and the ring have the hand in the path, like every small drawing of Faro (art/paint-data.ts, art/marks-data.ts):
 * plain paths, no filter, the same on every device. Every word in it is a text node.
 */

const r1 = (v: number) => Math.round(v * 10) / 10
const r3 = (v: number) => Math.round(v * 1000) / 1000

/**
 * The stroke the Bitácora paints under its titles (styles/bitacora.css `.bt-label::after`), in its own 100 × 10 box:
 * the same hand, written as numbers.
 */
const BRUSH = [
  ['M', 1.5, 5.6],
  ['C', 14, 3.2, 38, 2.4, 62, 2.6],
  ['C', 78, 2.7, 92, 3.4, 98.6, 4.6],
  ['C', 99.6, 5.4, 98.8, 6.6, 97, 6.9],
  ['C', 84, 7.6, 70, 7.4, 56, 8],
  ['C', 38, 8.8, 18, 9.2, 3.4, 8.6],
  ['C', 0.8, 8.2, 0.2, 6.6, 1.5, 5.6],
  ['Z'],
]
  .map((segment) => segment.join(' '))
  .join('')

function Brush({ at, className, height = 8 }: { at: { x: number; y: number; w: number }; className: string; height?: number }) {
  // The stretch is in thousandths: in tenths a stroke of 337 px would be drawn 340 wide.
  return <path className={className} d={BRUSH} transform={`translate(${at.x} ${at.y}) scale(${r3(at.w / 100)} ${r3(height / 10)})`} />
}

// ── What is painted ───────────────────────────────────────────────────────────────────────────────────────

/** Blots kept by their size and tremor: the same few shapes serve every day of every calendar. */
const blots = new Map<string, { body: string; pool: string }>()
const VARIANTS = 24

/** A blot of radius `r` at the origin, with its own hand: the water, with its rim, and the pigment that settled in it. */
function blotOf(r: number, seed: number) {
  const key = `${r}|${seed % VARIANTS}`
  let hit = blots.get(key)
  if (!hit) {
    const s = seed % VARIANTS
    // Not a circle: a little longer one way, turned a little, as a drop of water is.
    const d = rot(O(0, 0, r, r * (0.86 + (s % 7) * 0.03)), (s * 37) % 180, 0, 0)
    hit = paintShape(d, seedOf(`blot:${s}`), HAND.blot)
    blots.set(key, hit)
    if (blots.size > 300) blots.delete(blots.keys().next().value!)
  }
  return hit
}

/** The ring round today's number: a circle by hand, drawn once and kept. */
const rings = new Map<string, string>()
function ringOf(cx: number, cy: number, r: number, seed: number) {
  const key = `${cx}|${cy}|${r}|${seed}`
  let d = rings.get(key)
  if (!d) {
    d = shake(ring(cx, cy, r), seed, { amount: 0.55, wave: 7, step: 1, digits: 1 })
    rings.set(key, d)
    if (rings.size > 200) rings.delete(rings.keys().next().value!)
  }
  return d
}

/** One drop of paint: washed, with the hand in its path, or (a calendar with very many) a plain wash with its edge. */
function Blot({ x, y, r, n, seed, paint, i, also }: { x: number; y: number; r: number; n: number; seed: number; paint: boolean; i?: number; also?: string }) {
  const cls = `pc-blot ${tone(n)}${also ? ` ${also}` : ''}`
  if (!paint) return <circle className={`fill ${cls}`} cx={x} cy={y} r={r} />
  const p = blotOf(r, seed)
  return (
    <g className={`pp-wash ${cls}`} transform={`translate(${x} ${y})`} style={i === undefined ? undefined : ({ '--i': i } as CSSProperties)}>
      <path className="pp-body" d={p.body} />
      <path className="pp-pool" d={p.pool} />
    </g>
  )
}

// ── A day's heading, and a thing on its line ──────────────────────────────────────────────────────────────

/**
 * Where today's ring goes: the layout measures the heading's letters by estimate, and the drawing puts the ring right on
 * the number once they are laid (the serif of a name is never exactly the width estimated).
 */
function useRingOn(ring: DayHead['ring']) {
  const when = useRef<SVGTSpanElement>(null)
  const [cx, setCx] = useState(ring?.cx)
  useLayoutEffect(() => {
    setCx(ring?.cx)
    const el = when.current
    if (!ring || !el || typeof el.getStartPositionOfChar !== 'function') return
    try {
      const x0 = el.getStartPositionOfChar(0).x
      const x1 = el.getEndPositionOfChar(ring.len - 1).x
      if (Number.isFinite(x0) && x1 > x0) setCx(r1((x0 + x1) / 2))
    } catch {
      // Not laid out (a test, a page out of sight): the layout's own measure stands.
    }
  }, [ring?.cx, ring?.cy, ring?.at, ring?.len])
  return { when, at: ring && cx !== undefined ? { ...ring, cx } : ring }
}

function Head({ h, paint = true }: { h: DayHead; paint?: boolean }) {
  const { when, at } = useRingOn(h.ring)
  return (
    <g className={`pc-head${h.today ? ' pc-today' : ''}${h.empty ? ' pc-quiet' : ''}`}>
      {at && <Blot x={at.cx} y={at.cy} r={r1(at.r - 1.4)} n={2} seed={seedOf(`sun:${h.date}`)} paint={paint} also="pc-sun" />}
      {at && <path className="pc-ring" d={ringOf(at.cx, at.cy, at.r, seedOf(`ring:${h.date}`))} pathLength={100} />}
      <text className="pc-name" x={h.x} y={h.base}>
        {h.name}
        {at ? (
          // Today's number on its own, with air on both sides for its ring (calendar.ts RING_AIR).
          <>
            {at.at > 0 && (
              <tspan className="pc-when" dx={7}>
                {h.when.slice(0, at.at)}
              </tspan>
            )}
            <tspan ref={when} className="pc-when" dx={at.at > 0 ? RING_AIR.after : RING_AIR.alone}>
              {h.when.slice(at.at, at.at + at.len)}
            </tspan>
            {at.at + at.len < h.when.length && (
              <tspan className="pc-when" dx={RING_AIR.then}>
                {h.when.slice(at.at + at.len)}
              </tspan>
            )}
          </>
        ) : (
          <tspan className="pc-when" dx={7}>
            {h.when}
          </tspan>
        )}
        {h.span && (
          <>
            <tspan dx={7}>{`– ${h.span.name}`}</tspan>
            <tspan className="pc-when" dx={7}>
              {h.span.when}
            </tspan>
          </>
        )}
        {h.quiet && !h.quietAt && (
          <tspan className="pc-words" dx={14}>
            {h.quiet}
          </tspan>
        )}
      </text>
      {h.quiet && h.quietAt && (
        <text className="pc-words" x={h.quietAt.x} y={h.quietAt.base}>
          {h.quiet}
        </text>
      )}
      {h.thread && <path className="pc-thread" d={`M${h.thread.x} ${h.thread.y0}L${h.thread.x} ${h.thread.y1}`} pathLength={100} />}
    </g>
  )
}

function Row({ row, paint }: { row: CalendarRow; paint: boolean }) {
  const ev = row.event
  const hour = row.hour
  return (
    <g className="pc-row">
      <Blot x={row.dot.x} y={row.dot.y} r={4.5} n={calTone(ev.tone)} seed={seedOf(`${ev.date}|${ev.i}`)} paint={paint} i={row.dayIndex} />
      {hour && (
        <text className="pc-hour" x={hour.x} y={hour.base} textAnchor={hour.anchor === 'end' ? 'end' : 'start'}>
          {hour.anchor === 'end' ? hour.start : (hour.label ?? hour.start)}
        </text>
      )}
      {hour?.end && hour.endBase !== undefined && (
        <text className="pc-hour pc-hour-end" x={hour.x} y={hour.endBase} textAnchor="end">
          {hour.end}
        </text>
      )}
      {row.titleLines.map((line, k) => (
        <text key={k} className="pc-title" x={row.textX} y={r1(row.base + k * row.lead.title)}>
          {line}
        </text>
      ))}
      {row.subLines.map((line, k) => (
        <text key={k} className="pc-sub" x={row.textX} y={r1(row.subBase + k * row.lead.sub)}>
          {line}
        </text>
      ))}
    </g>
  )
}

/** A week as a list and an agenda: the days one under another. */
function Lines({ heads, rows, W, H, className, label, fresh, title, empty }: { heads: DayHead[]; rows: CalendarRow[]; W: number; H: number; className: string; label?: string; fresh?: boolean; title?: { text: string; base: number }; empty?: { words: string; base: number } }) {
  // One blot for each thing: painted while the sheet has few, so a calendar of hundreds stays light (`paints`).
  const paint = paints(8, rows.length, rows.length * 27, HAND.blot)
  return (
    <svg className={`plot pc ${className}`} width={W} height={H} viewBox={`0 0 ${W} ${H}`} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} focusable="false" data-fresh={fresh ? '' : undefined}>
      {title && (
        <text className="pc-heading" x={2} y={title.base}>
          {title.text}
        </text>
      )}
      {empty && (
        <text className="pc-empty" x={2} y={empty.base}>
          {empty.words}
        </text>
      )}
      {heads.map((h) => (
        <Head key={h.date} h={h} paint={paint} />
      ))}
      {rows.map((row) => (
        <Row key={row.i} row={row} paint={paint} />
      ))}
    </svg>
  )
}

// ── The week in seven columns (a wide sheet) ─────────────────────────────────────────────────────────────

function Columns({ L, label, fresh }: { L: WeekCalendarLayout; label: string; fresh?: boolean }) {
  const paint = paints(8, L.blocks.length, L.blocks.length * 27, HAND.blot)
  return (
    <svg className="plot pc pc-week pc-cols" width={L.W} height={L.H} viewBox={`0 0 ${L.W} ${L.H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined} style={L.type ? ({ '--pc-title': `${L.type.title}px`, '--pc-sub': `${L.type.sub}px`, '--pc-hour': `${L.type.hour}px` } as CSSProperties) : undefined}>
      {L.title && (
        <text className="pc-heading" x={2} y={L.titleBase}>
          {L.title}
        </text>
      )}
      {L.days.map((h) => (
        <Head key={h.date} h={h} paint={paint} />
      ))}
      {L.blocks.map((row) => (
        <Row key={row.i} row={row} paint={paint} />
      ))}
    </svg>
  )
}

// ── The month ────────────────────────────────────────────────────────────────────────────────────────────

function MonthView({ L, label, fresh }: { L: MonthCalendarLayout; label: string; fresh?: boolean }) {
  const { W, H, grid, cells, compact } = L
  const all = cells.flatMap((c) => c.blots)
  const paint = paints(Math.min(8, ...all.map((b) => 2 * b.r)), all.length, all.reduce((n, b) => n + 2 * Math.PI * b.r, 0), HAND.blot)
  let blot = 0
  return (
    <svg className="plot pc pc-month" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined}>
      {L.title && (
        <text className="pc-heading pc-month-title" x={2} y={L.titleBase}>
          {L.title}
        </text>
      )}
      {L.weekdays.map((wd, c) => (
        <text key={c} className="pc-weekday" x={r1(compact ? (c + 0.5) * grid.cw : c * grid.cw + 8)} y={L.weekdayBase} textAnchor={compact ? 'middle' : 'start'}>
          {wd}
        </text>
      ))}
      {grid.ys.map((y, r) => (
        <line key={r} className={r === 0 ? 'base' : 'grid'} x1={0} x2={W} y1={y} y2={y} />
      ))}
      {cells.map((cell) => {
        if (!cell.inMonth || !cell.num) return null
        const num = cell.num
        return (
          <g key={`${cell.r}:${cell.c}`} className="pc-day">
            {cell.ring && <Blot x={cell.ring.cx} y={cell.ring.cy} r={r1(cell.ring.r - 1.4)} n={2} seed={seedOf(`sun:${cell.date}`)} paint={paint} also="pc-sun" />}
            {cell.ring && <path className="pc-ring" d={ringOf(cell.ring.cx, cell.ring.cy, cell.ring.r, seedOf(`ring:${cell.date}`))} pathLength={100} />}
            <text className={`pc-num${cell.events.length ? ' pc-num-busy' : ''}`} x={num.x} y={num.base} textAnchor={num.anchor}>
              {cell.day}
            </text>
            {cell.blots.map((b, k) => (
              <Blot key={k} x={b.x} y={b.y} r={b.r} n={b.tone} seed={seedOf(`${cell.date}|${k}`)} paint={paint} i={blot++} />
            ))}
            {cell.more > 0 && cell.moreAt && (
              <text className="pc-count" x={cell.moreAt.x} y={cell.moreAt.base}>
                +{cell.more}
              </text>
            )}
            {cell.said?.lines.map((line, k) => (
              <text key={k} className="pc-said" x={cell.said!.x} y={r1(cell.said!.base + k * cell.said!.lead)}>
                {line}
              </text>
            ))}
          </g>
        )
      })}
    </svg>
  )
}

export function CalendarPlot({ L, label, fresh }: { L: CalendarLayout; label: string; fresh?: boolean }) {
  if (L.kind === 'month') return <MonthView L={L} label={label} fresh={fresh} />
  if (L.kind === 'week') return L.stacked || L.empty ? <Lines heads={L.days} rows={L.blocks} W={L.W} H={L.H} className="pc-week" label={label} fresh={fresh} title={L.title ? { text: L.title, base: L.titleBase } : undefined} empty={L.empty} /> : <Columns L={L} label={label} fresh={fresh} />
  return <Lines heads={(L as AgendaCalendarLayout).groups} rows={(L as AgendaCalendarLayout).rows} W={L.W} H={L.H} className="pc-agenda" label={label} fresh={fresh} empty={(L as AgendaCalendarLayout).empty} />
}

// ── What the light leaves on the sheet ───────────────────────────────────────────────────────────────────

/**
 * What she is looking at or has picked, in ink (the kit's own lamp, brush and hairlines stand aside on a sheet:
 * `data-plot='sheet'`): a picked day or thing is underlined by a brush stroke of ink, as a word is; with the keys, a
 * ring of --lamp goes round it, the one place the lamp shows when she is exploring.
 */
export function CalendarLight({ L, seen }: { L: CalendarLayout; seen: Exploring }) {
  const lit = seen.lit
  const picked = seen.picked.at(-1)
  // A phone's month of few things has them written under it, always (calendar.ts `list`): a day she picks is underlined
  // there by its number's brush, and opens nothing more.
  const list = L.kind === 'month' ? L.list : undefined
  const written = list && <Lines key="list" heads={list.heads} rows={list.rows} W={L.W} H={list.H} className="pc-under pc-list" />
  if (!lit && !picked) return written ?? null
  // A day of the month she has picked opens under it, as a line of hours: the ficha would only cover the month.
  const open = L.kind === 'month' && picked?.k === 'cell' && !list ? L.cells.find((c) => c.r === picked.r && c.c === picked.c) : undefined
  const day = open && dayLines(open, L.W)
  let brush: { x: number; y: number; w: number } | undefined
  let focus: { cx: number; cy: number; r: number } | undefined
  const at = (spot: typeof picked) => {
    if (!spot) return undefined
    if (L.kind === 'month' && spot.k === 'cell') return L.cells.find((c) => c.r === spot.r && c.c === spot.c && c.inMonth)
    if (L.kind !== 'month' && spot.k === 'cat') return L.kind === 'week' ? L.blocks[spot.i] : L.rows[spot.i]
    return undefined
  }
  const mark = (spot: typeof picked, ink: boolean) => {
    const it = at(spot)
    if (!it) return
    if (!('titleLines' in it)) {
      // A day: round its number (the ring grows past today's), or underline it.
      const n = it.num
      if (!n) return
      if (ink) brush = { x: r1(n.cx - n.w / 2 - 5), y: r1(n.base + 4), w: r1(n.w + 10) }
      // On a phone the number has the room of its day; in a wide month its blots and its first thing are right beside it and under it, so the ring hugs the number.
      else focus = { cx: n.cx, cy: n.cy, r: L.kind === 'month' && !L.compact ? (it.ring?.r ?? Math.max(10, n.w / 2 + 3.5)) + 1 : (it.ring?.r ?? Math.max(10.5, n.w / 2 + 6)) + 4 }
      return
    }
    // A thing: underline its title, or round its drop of paint.
    if (ink) {
      const column = L.kind === 'week' && !L.stacked
      // Under the last line of the title, as wide as that line: a longer one above does not make the stroke longer than the words it is under.
      const last = it.base + (it.titleLines.length - 1) * it.lead.title
      const w = textWidth(it.titleLines.at(-1) ?? '', column ? (L.type?.title ?? 13.5) : 15)
      brush = { x: r1(it.textX - 2), y: r1(last + 4), w: r1(Math.min(w + 8, L.W - it.textX)) }
    } else focus = { cx: it.dot.x, cy: it.dot.y, r: 9 }
  }
  mark(picked, true)
  if (lit?.by === 'key') mark(lit.spot, false)
  return (
    <>
      {(brush || focus) && (
        <svg className="pl-cells pc-light" width={L.W} height={L.H} viewBox={`0 0 ${L.W} ${L.H}`} aria-hidden="true" focusable="false">
          {brush && <Brush at={brush} className="pc-picked" height={3.4} />}
          {focus && <path className="pc-focus" d={ringOf(focus.cx, focus.cy, focus.r, seedOf('focus'))} />}
        </svg>
      )}
      {day && <Lines key={open!.date} heads={[day.head]} rows={day.rows} W={L.W} H={day.H} className="pc-under" />}
      {written}
    </>
  )
}
