import { t } from '../../../i18n/index.ts'
import type { Spot } from '../../explore/hits.ts'
import type { Exploring, Readout } from '../../explore/state.ts'
import { calTone, layoutCalendar } from './calendar.ts'
import { flowModel } from './flow.ts'
import { categoryLabels, formatDateLabel, formatShare, formatValue } from './format.ts'
import { dotSeries } from './layout.ts'
import { finite, histogram, list } from './plot.ts'
import { comboBar, FALL, ONE, seriesStyles, seriesTones } from './tones.ts'
import { flattenTree } from './tree.ts'
import type { CalendarChart, Chart, DiagramChart, FlowChart, HeatmapChart, QuadrantChart, ScatterChart, TreeChart, ValueFormat } from './types.ts'

/*
 * What the ficha of a chat chart says, and the sentence the live region speaks (diseno-visuales.md §1.2, §1.6, §2.8):
 * one category, the difference between two picked, or a stretch. Pure, from the chart the server validated and the
 * state the kit keeps (components/explore/state.ts); figures in the visual's language, words in hers, every one of
 * them a text node where it is drawn. A chart does not know what is good: a difference is never ok or warn.
 *
 *   one        «AGOSTO» · 1.240 € · a row per series (Total in the stacked ones) · the milestone of that category
 *   two        «JULIO → SEPTIEMBRE» · the difference, from the first on the axis to the second · its % in soft ink
 *   stretch    «JUN – SEP» · bars: the sum (and the average with one series); lines: the change and the average
 *
 * And what is not along an axis: a flow («NÓMINA → ALQUILER» · its value · its share of where it comes from; a name
 * with where it goes), a point («its label» · x and y), a cell («LUN · 10» · its value), a web's spoke (a row per
 * series, as a category).
 */

/** A series as the ficha reads it: its name, its place among the series, the tone it is drawn in, and its value at each category. */
interface Column {
  name: string
  /** What the keys (↑ ↓) and the legend's solo count: the series' place in the chart. */
  series: number
  /** The tone it is drawn in: tones.ts decides it, for the plot, the legend and this. */
  tone: number
  /** It is drawn as a shape (a wash): in ink, its drop is the ink diluted, as the legend's. */
  shape?: boolean
  values: (number | null)[]
  /** Bars add up along a stretch; a line changes from its first value to its last. */
  along: 'sum' | 'change'
}

interface Reading {
  labels: string[]
  columns: Column[]
  stacked: boolean
  fmt: (v: number, signed?: boolean) => string
  /** One category's own headline when it is not just the value (a waterfall's step, a share, «v / max»). */
  one?: (i: number) => { value: string; note?: string; delta?: string }
  /** What two picked are told apart by (a waterfall: where each leaves the running total). */
  level?: (i: number) => number | null
  /** A milestone's words at this category. */
  mark?: (i: number) => string | undefined
}

const fmtOf = (vf: ValueFormat | undefined, locale: string) => (v: number, signed = false) => formatValue(v, vf, locale, signed ? { signed: true } : {})

/** A change in percent of where it started, in soft ink; none from zero. */
function percent(from: number | null, change: number | null, locale: string): string | undefined {
  if (!finite(from) || !finite(change) || from === 0) return undefined
  const p = (change / Math.abs(from)) * 100
  return formatValue(p, { format: 'percent', decimals: Math.abs(p) < 10 ? 1 : 0 }, locale, { signed: true })
}

function reading(c: Chart, locale: string, solo: number | undefined): Reading | undefined {
  switch (c.type) {
    case 'bar':
    case 'line':
    case 'area':
    case 'combo': {
      const raw = list(c.labels).map(String)
      const labels = categoryLabels(raw, locale)
      const n = labels.length
      // The same series, in the same order and tones, as plot.ts draws them.
      const styles = seriesStyles(c)
      const all: Column[] = list(c.series)
        .filter((x) => x && Array.isArray(x.values))
        .map((x, j) => ({
          name: String(x.name ?? ''),
          series: j,
          tone: styles[j]!.tone,
          shape: styles[j]!.shape,
          values: Array.from({ length: n }, (_, i) => (finite(x.values[i]) ? (x.values[i] as number) : null)),
          along: c.type === 'bar' || (c.type === 'combo' && comboBar(x, j)) ? 'sum' : 'change',
        }))
      const columns = solo !== undefined && all[solo] ? [all[solo]!] : all
      const marks = list(c.marks).filter((m) => m && typeof m.at === 'string' && typeof m.label === 'string')
      return {
        labels,
        columns,
        stacked: (c.type === 'bar' || c.type === 'area') && c.stacked === true && columns.length > 1,
        fmt: fmtOf(c, locale),
        mark: marks.length ? (i) => marks.find((m) => m.at === raw[i] || m.at === labels[i])?.label : undefined,
      }
    }
    case 'histogram': {
      const m = histogram(c, locale)
      const counts = m.labels.map((_, i) => m.rects.find((r) => r.i === i)?.to ?? null)
      return { labels: m.labels, columns: [{ name: c.yLabel ?? '', series: 0, tone: ONE, values: counts, along: 'sum' }], stacked: false, fmt: fmtOf(undefined, locale) }
    }
    case 'waterfall': {
      const steps = list(c.steps).filter((x) => x && typeof x.label === 'string')
      const fmt = fmtOf(c, locale)
      let run = 0
      const levels = steps.map((s) => {
        if (!s.total && finite(s.value)) run += s.value
        return run
      })
      // Along a stretch the steps add up; a total is where it already stands, not a step.
      const values = steps.map((s) => (s.total || !finite(s.value) ? null : s.value))
      return {
        labels: steps.map((s) => s.label),
        columns: [{ name: '', series: 0, tone: FALL.up, values, along: 'sum' }],
        stacked: false,
        fmt,
        level: (i) => levels[i] ?? null,
        one: (i) => (steps[i]!.total ? { value: fmt(levels[i]!) } : { value: values[i] === null ? t('visual.sinDato') : fmt(values[i]!, true), note: `${t('visual.acumulado')}: ${fmt(levels[i]!)}` }),
      }
    }
    case 'funnel': {
      const stages = list(c.stages).filter((x) => x && finite(x.value))
      const fmt = fmtOf(c, locale)
      const first = stages[0]?.value ?? 0
      return {
        labels: stages.map((x) => String(x.label)),
        columns: [{ name: '', series: 0, tone: ONE, values: stages.map((x) => x.value), along: 'sum' }],
        stacked: false,
        fmt,
        one: (i) => ({ value: fmt(stages[i]!.value), note: i && first ? t('visual.delInicio', { pct: formatShare(stages[i]!.value, first, locale) }) : undefined }),
      }
    }
    case 'progress': {
      const items = list(c.items).filter((x) => x && finite(x.value) && finite(x.max))
      const fmt = fmtOf(c, locale)
      return {
        labels: items.map((x) => String(x.label)),
        columns: [{ name: '', series: 0, tone: ONE, values: items.map((x) => x.value), along: 'sum' }],
        stacked: false,
        fmt,
        one: (i) => ({ value: `${fmt(items[i]!.value)} / ${fmt(items[i]!.max)}`, note: items[i]!.max > 0 ? t('visual.deLaMeta', { pct: formatShare(items[i]!.value, items[i]!.max, locale) }) : undefined }),
      }
    }
    case 'radar': {
      // A spoke is read as a category: a row per series.
      const axes = list(c.axes).map(String)
      const styles = seriesStyles(c)
      const columns: Column[] = list(c.series)
        .filter((x) => x && Array.isArray(x.values))
        .map((x, j) => ({ name: String(x.name ?? ''), series: j, tone: styles[j]!.tone, shape: styles[j]!.shape, values: axes.map((_, i) => (finite(x.values[i]) ? (x.values[i] as number) : null)), along: 'sum' }))
      return { labels: axes, columns: solo !== undefined && columns[solo] ? [columns[solo]!] : columns, stacked: false, fmt: fmtOf(c, locale) }
    }
    case 'pie':
    case 'donut': {
      // The parts that are drawn (layout.ts `layoutParts`): a finite value over zero.
      const slices = list(c.slices).filter((x) => x && finite(x.value) && x.value > 0)
      const total = slices.reduce((s, x) => s + x.value, 0)
      const fmt = fmtOf(c, locale)
      return {
        labels: slices.map((x) => String(x.label)),
        columns: [{ name: '', series: 0, tone: ONE, values: slices.map((x) => x.value), along: 'sum' }],
        stacked: false,
        fmt,
        one: (i) => ({ value: fmt(slices[i]!.value), delta: t('visual.delTotal', { pct: formatShare(slices[i]!.value, total, locale) }) }),
      }
    }
    default:
      return undefined
  }
}

/** Which category or part a spot is. */
const indexOf = (s: Spot): number => (s.k === 'cell' ? s.r : s.i)
const seriesOf = (s: Spot): number | undefined => (s.k === 'cat' ? s.s : undefined)

const sentence = (...parts: (string | undefined)[]) =>
  parts
    .filter((p): p is string => !!p)
    .map((p) => (/[.!?…]$/.test(p) ? p : `${p}.`))
    .join(' ')

/** What one category says. */
function one(r: Reading, i: number, s: number | undefined): Readout | undefined {
  const label = r.labels[i]
  if (label === undefined) return undefined
  const mark = r.mark?.(i)
  const note = mark ? t('visual.hito', { label: mark }) : undefined
  const missing = t('visual.sinDato')
  if (r.columns.length === 1) {
    const v = r.columns[0]!.values[i] ?? null
    const head = r.one?.(i) ?? { value: v === null ? missing : r.fmt(v) }
    const said = head.note ?? note
    return { kicker: label, value: head.value, rows: [], delta: head.delta ? { text: head.delta, tone: 'soft' } : undefined, note: said, spoken: sentence(`${label}: ${head.value}`, head.delta, said) }
  }
  const rows: Readout['rows'] = r.columns.map((col) => {
    const v = col.values[i] ?? null
    return { tone: col.tone, name: col.name, value: v === null ? missing : r.fmt(v), strong: s === col.series || undefined, shape: col.shape || undefined }
  })
  if (r.stacked) {
    const there = r.columns.map((col) => col.values[i]).filter(finite)
    rows.push({ tone: 5, name: t('visual.total'), value: there.length ? r.fmt(there.reduce((a, b) => a + b, 0)) : missing, strong: true })
  }
  // With the keys on one series (↑ ↓), that one is what is said.
  const lone = s !== undefined ? rows.find((_, k) => r.columns[k]?.series === s) : undefined
  const spoken = lone ? sentence(label, `${lone.name}: ${lone.value}`, note) : sentence(label, ...rows.map((x) => `${x.name}: ${x.value}`), note)
  return { kicker: label, value: '', rows, note, spoken }
}

/** Two picked, told apart: from the first on the axis to the second, whatever the order she picked them in. */
function two(r: Reading, a: number, b: number, locale: string): Readout | undefined {
  const [i, j] = a <= b ? [a, b] : [b, a]
  const [la, lb] = [r.labels[i], r.labels[j]]
  if (la === undefined || lb === undefined) return undefined
  const kicker = `${la} → ${lb}`
  const lead = t('explorar.tramo', { from: la, to: lb })
  const missing = t('visual.sinDato')
  const at = (col: Column, k: number) => (r.level ? r.level(k) : (col.values[k] ?? null))
  const diff = (col: Column) => {
    const [x, y] = [at(col, i), at(col, j)]
    return finite(x) && finite(y) ? { from: x, d: y - x } : undefined
  }
  if (r.columns.length === 1) {
    const d = diff(r.columns[0]!)
    const value = d ? r.fmt(d.d, true) : missing
    const pct = d ? percent(d.from, d.d, locale) : undefined
    return { kicker, value, rows: [], delta: pct ? { text: pct, tone: 'soft' } : undefined, spoken: sentence(`${lead}: ${value}${pct ? ` (${pct})` : ''}`) }
  }
  const rows: Readout['rows'] = r.columns.map((col) => {
    const d = diff(col)
    return { tone: col.tone, name: col.name, value: d ? r.fmt(d.d, true) : missing, shape: col.shape || undefined }
  })
  if (r.stacked) {
    const sum = (k: number) => r.columns.map((col) => col.values[k]).filter(finite).reduce((x, y) => x + y, 0)
    rows.push({ tone: 5, name: t('visual.total'), value: r.fmt(sum(j) - sum(i), true), strong: true })
  }
  return { kicker, value: '', rows, spoken: sentence(lead, ...rows.map((x) => `${x.name}: ${x.value}`)) }
}

/** What a stretch comes to, for one series: its sum and average, or its change and average. */
function along(col: Column, from: number, to: number): { total?: number; first?: number; mean?: number } {
  const there = col.values.slice(from, to + 1).filter(finite)
  if (!there.length) return {}
  const sum = there.reduce((a, b) => a + b, 0)
  return col.along === 'sum' ? { total: sum, mean: sum / there.length } : { total: there.at(-1)! - there[0]!, first: there[0]!, mean: sum / there.length }
}

/** A stretch: «JUN – SEP», with what it adds up to (bars) or how much it changed (lines). */
function stretch(r: Reading, a: number, b: number, locale: string): Readout | undefined {
  const [i, j] = a <= b ? [a, b] : [b, a]
  const [la, lb] = [r.labels[i], r.labels[j]]
  if (la === undefined || lb === undefined) return undefined
  const kicker = `${la} – ${lb}`
  const lead = t('explorar.tramo', { from: la, to: lb })
  const missing = t('visual.sinDato')
  if (r.columns.length === 1) {
    const col = r.columns[0]!
    const got = along(col, i, j)
    if (got.total === undefined) return { kicker, value: missing, rows: [], spoken: sentence(lead, missing) }
    const sum = col.along === 'sum'
    const value = r.fmt(got.total, !sum)
    const pct = sum ? undefined : percent(got.first ?? null, got.total, locale)
    const mean = `${t('visual.media')}: ${r.fmt(got.mean!)}`
    return { kicker, value, rows: [], delta: pct ? { text: pct, tone: 'soft' } : undefined, note: mean, spoken: sentence(lead, `${t(sum ? 'visual.suma' : 'visual.cambio')}: ${value}${pct ? ` (${pct})` : ''}`, mean) }
  }
  const rows: Readout['rows'] = r.columns.map((col) => {
    const got = along(col, i, j)
    return { tone: col.tone, name: col.name, value: got.total === undefined ? missing : r.fmt(got.total, col.along === 'change'), shape: col.shape || undefined }
  })
  const sums = r.columns.every((col) => col.along === 'sum')
  const changes = r.columns.every((col) => col.along === 'change')
  if (r.stacked && sums) {
    const all = r.columns.flatMap((col) => col.values.slice(i, j + 1).filter(finite))
    rows.push({ tone: 5, name: t('visual.total'), value: all.length ? r.fmt(all.reduce((x, y) => x + y, 0)) : missing, strong: true })
  }
  const note = sums ? t('visual.suma') : changes ? t('visual.cambio') : undefined
  return { kicker, value: '', rows, note, spoken: sentence(lead, note, ...rows.map((x) => `${x.name}: ${x.value}`)) }
}

/**
 * What the ficha says for this state of the chart: a stretch first (it is its own light); then what is lit, unless
 * it is one of two picked (then their difference, which is what picking the second asked for); then what is picked.
 * `solo`: the series isolated from the legend, read alone.
 */
export function readout(c: Chart, s: Exploring, locale: string, o: { solo?: number } = {}): Readout | undefined {
  if (c.type === 'flow') return flowRead(c, s, locale)
  if (c.type === 'scatter' || c.type === 'bubble') return dotRead(c, s, locale)
  if (c.type === 'heatmap') return cellRead(c, s, locale)
  if (c.type === 'tree') return treeRead(c, s)
  if (c.type === 'calendar') return calendarRead(c, s, locale)
  if (c.type === 'quadrant') return quadrantRead(c, s, locale)
  if (c.type === 'diagram') return diagramRead(c, s)
  const r = reading(c, locale, o.solo)
  if (!r || !r.labels.length) return undefined
  if (s.range) return stretch(r, s.range.from, s.range.to, locale)
  // The same category picked twice (by the keys on one series, then by a click) is one pick.
  const picks = s.picked.map(indexOf).filter((i, k, all) => all.indexOf(i) === k)
  const lit = s.lit?.spot
  if (lit && !(picks.length === 2 && picks.includes(indexOf(lit)))) return one(r, indexOf(lit), seriesOf(lit))
  if (picks.length === 2) return two(r, picks[0]!, picks[1]!, locale)
  if (picks.length === 1) return one(r, picks[0]!, undefined)
  return undefined
}

// ── What is not along an axis ──

/** The spot the ficha speaks of: what is lit, else the last picked. */
const held = (s: Exploring): Spot | undefined => s.lit?.spot ?? s.picked.at(-1)

/** How many of a name's flows its ficha lists one by one; the rest go in one row. */
const FLOW_ROWS = 5

/**
 * A flow: one flow («NÓMINA → ALQUILER», its value and its share of where it comes from), or a name (what goes
 * through it, and where it goes, the largest first; at the end of the water, where it comes from).
 */
function flowRead(c: FlowChart, s: Exploring, locale: string): Readout | undefined {
  const spot = held(s)
  if (!spot || (spot.k !== 'link' && spot.k !== 'node')) return undefined
  const m = flowModel(c)
  const fmt = fmtOf(c, locale)
  const tone = (from: number) => 1 + (m.col[from]! % 4)
  if (spot.k === 'link') {
    const l = m.links[spot.i]
    if (!l) return undefined
    const [a, b] = [m.names[l.from]!, m.names[l.to]!]
    const value = fmt(l.value)
    const share = m.value[l.from] ? t('visual.deOrigen', { pct: formatShare(l.value, m.value[l.from]!, locale), name: a }) : undefined
    return { kicker: `${a} → ${b}`, value, rows: [], delta: share ? { text: share, tone: 'soft' } : undefined, spoken: sentence(`${t('explorar.tramo', { from: a, to: b })}: ${value}`, share) }
  }
  const i = spot.i
  const name = m.names[i]
  if (name === undefined) return undefined
  const value = fmt(m.value[i]!)
  // Where it goes; a name the water ends in, where it comes from.
  const goes = m.away[i]! > 0
  const ends = m.links
    .filter((l) => (goes ? l.from === i : l.to === i))
    .map((l) => ({ other: goes ? l.to : l.from, value: l.value, tone: tone(l.from) }))
    .sort((x, y) => y.value - x.value)
  const shown = ends.length > FLOW_ROWS + 1 ? ends.slice(0, FLOW_ROWS) : ends
  const rest = ends.slice(shown.length)
  const rows: Readout['rows'] = shown.map((e) => ({ tone: e.tone, name: `${goes ? '→' : '←'} ${m.names[e.other]!}`, value: fmt(e.value) }))
  if (rest.length) rows.push({ tone: 5, name: t('visual.yMas', { n: rest.length }), value: fmt(rest.reduce((x, e) => x + e.value, 0)) })
  const said = shown.map((e) => `${goes ? t('explorar.tramo', { from: name, to: m.names[e.other]! }) : t('explorar.tramo', { from: m.names[e.other]!, to: name })}: ${fmt(e.value)}`)
  return { kicker: name, value, rows, spoken: sentence(`${name}: ${value}`, ...said, rest.length ? `${t('visual.yMas', { n: rest.length })}: ${fmt(rest.reduce((x, e) => x + e.value, 0))}` : undefined) }
}

/** A point: its label (or its series), x and y (and its size); two picked, how far apart they are. */
function dotRead(c: ScatterChart, s: Exploring, locale: string): Readout | undefined {
  const series = dotSeries(c)
  const tones = seriesTones(c)
  const toneOf = (k: number) => tones[k] ?? 0
  const names = list(c.series).map((x) => String(x?.name ?? ''))
  const fx = (v: number, signed = false) => formatValue(v, c.xFormat ?? {}, locale, signed ? { signed: true } : {})
  const fy = fmtOf(c, locale)
  const [xn, yn] = [c.xLabel || 'x', c.yLabel || 'y']
  const point = (sp: Spot | undefined) => (sp && sp.k === 'dot' ? series[sp.s]?.[sp.i] && { q: series[sp.s]![sp.i]!, s: sp.s } : undefined)
  const kick = (p: { q: { label?: string }; s: number }) => (p.q.label ? p.q.label : names[p.s]!)
  const picks = s.picked.map(point).filter((p): p is NonNullable<typeof p> => !!p)
  const lit = point(s.lit?.spot)
  const litIsPicked = !!s.lit && s.picked.some((p) => sameDot(p, s.lit!.spot))
  if (picks.length === 2 && (!lit || litIsPicked)) {
    const [a, b] = picks[0]!.q.x <= picks[1]!.q.x ? [picks[0]!, picks[1]!] : [picks[1]!, picks[0]!]
    const rows: Readout['rows'] = [
      { tone: toneOf(a.s), name: xn, value: fx(b.q.x - a.q.x, true) },
      { tone: toneOf(b.s), name: yn, value: fy(b.q.y - a.q.y, true) },
    ]
    const lead = t('explorar.tramo', { from: kick(a), to: kick(b) })
    return { kicker: `${kick(a)} → ${kick(b)}`, value: '', rows, spoken: sentence(lead, ...rows.map((r) => `${r.name}: ${r.value}`)) }
  }
  const p = lit ?? picks.at(-1)
  if (!p) return undefined
  const rows: Readout['rows'] = [
    { tone: toneOf(p.s), name: xn, value: fx(p.q.x) },
    { tone: toneOf(p.s), name: yn, value: fy(p.q.y) },
    ...(c.type === 'bubble' && finite(p.q.size) ? [{ tone: toneOf(p.s), name: t('chat.vTamano'), value: formatValue(p.q.size, undefined, locale) }] : []),
  ]
  const note = p.q.label && names.length > 1 ? names[p.s] : undefined
  return { kicker: kick(p), value: '', rows, note, spoken: sentence(kick(p), note, ...rows.map((r) => `${r.name}: ${r.value}`)) }
}

const sameDot = (a: Spot, b: Spot) => a.k === 'dot' && b.k === 'dot' && a.s === b.s && a.i === b.i

/** A cell: its row and its column, and its value; two picked, their difference. */
function cellRead(c: HeatmapChart, s: Exploring, locale: string): Readout | undefined {
  const xs = list(c.x).map(String)
  const ys = list(c.y).map(String)
  const fmt = fmtOf(c, locale)
  const value = (sp: Spot) => (sp.k === 'cell' && finite(c.values?.[sp.r]?.[sp.c]) ? (c.values[sp.r]![sp.c] as number) : null)
  const name = (sp: Spot) => (sp.k === 'cell' && ys[sp.r] !== undefined && xs[sp.c] !== undefined ? { kicker: `${ys[sp.r]} · ${xs[sp.c]}`, said: `${ys[sp.r]}, ${xs[sp.c]}` } : undefined)
  const picks = s.picked.filter((p) => p.k === 'cell' && name(p))
  const lit = s.lit?.spot
  const litIsPicked = !!lit && picks.some((p) => p.k === 'cell' && lit.k === 'cell' && p.r === lit.r && p.c === lit.c)
  if (picks.length === 2 && (!lit || litIsPicked)) {
    const [a, b] = [picks[0]!, picks[1]!]
    const [va, vb] = [value(a), value(b)]
    const d = va !== null && vb !== null ? vb - va : null
    const shown = d === null ? t('visual.sinDato') : fmt(d, true)
    const pct = d === null ? undefined : percent(va, d, locale)
    return { kicker: `${name(a)!.kicker} → ${name(b)!.kicker}`, value: shown, rows: [], delta: pct ? { text: pct, tone: 'soft' } : undefined, spoken: sentence(`${t('explorar.tramo', { from: name(a)!.said, to: name(b)!.said })}: ${shown}${pct ? ` (${pct})` : ''}`) }
  }
  const sp = lit ?? picks.at(-1)
  const n = sp && name(sp)
  if (!sp || !n) return undefined
  const v = value(sp)
  const shown = v === null ? t('visual.sinDato') : fmt(v)
  return { kicker: n.kicker, value: shown, rows: [], spoken: sentence(`${n.said}: ${shown}`) }
}

/** A tree node: its name, parent context, subtitle and direct branches. */
function treeRead(c: TreeChart, s: Exploring): Readout | undefined {
  const spot = held(s)
  if (!spot || spot.k !== 'node') return undefined
  const { nodes } = flattenTree(c)
  const nd = nodes[spot.i]
  if (!nd) return undefined
  const parent = nd.parent !== null ? nodes[nd.parent] : undefined
  const kicker = parent ? `${parent.label} › ${nd.label}` : nd.label
  const shown = nd.children.slice(0, 5)
  const rest = nd.children.length - shown.length
  const rows: Readout['rows'] = shown.map((ci) => ({
    tone: 1,
    name: `→ ${nodes[ci]!.label}`,
    value: nodes[ci]!.subtitle ?? '',
  }))
  if (rest > 0) rows.push({ tone: 5, name: t('visual.yMas', { n: rest }), value: '' })
  const value = nd.subtitle ?? (nd.children.length ? t('visual.ramas', { n: nd.children.length }) : '')
  return { kicker, value, rows, spoken: sentence(kicker, value, ...shown.map((ci) => nodes[ci]!.label)) }
}

/** A calendar day cell (month) or event row (week / agenda). */
function calendarRead(c: CalendarChart, s: Exploring, locale: string): Readout | undefined {
  const spot = held(s)
  if (!spot) return undefined
  const L = layoutCalendar(c, 520, locale)
  if (L.kind === 'month' && spot.k === 'cell') {
    const cell = L.cells.find((x) => x.r === spot.r && x.c === spot.c && x.inMonth)
    if (!cell || !cell.date) return undefined
    const kicker = formatDateLabel(cell.date, locale, 'long')
    if (!cell.events.length) return { kicker, value: t('visual.sinEventos'), rows: [], spoken: sentence(kicker, t('visual.sinEventos')) }
    const shown = cell.events.slice(0, 5)
    const rest = cell.events.length - shown.length
    const rows: Readout['rows'] = shown.map((ev) => ({
      tone: calTone(ev.tone),
      name: `${ev.title}${ev.place ? ` · ${ev.place}` : ''}`,
      value: ev.timeLabel,
    }))
    if (rest > 0) rows.push({ tone: 5, name: t('visual.yMas', { n: rest }), value: '' })
    return { kicker, value: t('visual.eventos', { n: cell.events.length }), rows, spoken: sentence(kicker, ...shown.map((e) => `${e.timeLabel} ${e.title}`)) }
  }
  const ev = L.kind === 'week' && spot.k === 'cat' ? L.blocks[spot.i]?.event : L.kind === 'agenda' && spot.k === 'cat' ? L.rows[spot.i]?.event : undefined
  if (!ev) return undefined
  const day = formatDateLabel(ev.date, locale, 'long')
  const kicker = `${day} · ${ev.timeLabel}`
  return { kicker, value: ev.title, rows: [], note: ev.place, spoken: sentence(day, ev.timeLabel, ev.title, ev.place) }
}

/** A 2×2 quadrant point: its label, quadrant name, coordinates and detail; two picked show their difference. */
function quadrantRead(c: QuadrantChart, s: Exploring, locale: string): Readout | undefined {
  const pts = list(c.points).filter((p) => p && typeof p.label === 'string' && finite(p.x) && finite(p.y))
  if (!pts.length) return undefined
  const in0100 = pts.every((p) => p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100)
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  const midX = in0100 ? 50 : Math.min(...xs) / 2 + Math.max(...xs) / 2
  const midY = in0100 ? 50 : Math.min(...ys) / 2 + Math.max(...ys) / 2
  const quads = Array.isArray(c.quadrants) && c.quadrants.length === 4 ? c.quadrants : undefined
  const quadOf = (x: number, y: number) => (quads ? (y >= midY ? (x < midX ? quads[0]! : quads[1]!) : x < midX ? quads[2]! : quads[3]!) : '')
  const fmt = fmtOf(c, locale)
  const [xn, yn] = [c.xLabel || 'X', c.yLabel || 'Y']
  const picks = s.picked.filter((p): p is { k: 'dot'; s: number; i: number } => p.k === 'dot' && !!pts[p.i])
  const lit = s.lit?.spot && s.lit.spot.k === 'dot' && pts[s.lit.spot.i] ? s.lit.spot : undefined
  const litIsPicked = !!lit && picks.some((p) => p.i === lit.i)
  if (picks.length === 2 && (!lit || litIsPicked)) {
    const [a, b] = [pts[picks[0]!.i]!, pts[picks[1]!.i]!]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const rows: Readout['rows'] = [
      { tone: 0, name: xn, value: Number.isFinite(dx) ? fmt(dx, true) : `${fmt(a.x)} → ${fmt(b.x)}` },
      { tone: 1, name: yn, value: Number.isFinite(dy) ? fmt(dy, true) : `${fmt(a.y)} → ${fmt(b.y)}` },
    ]
    return { kicker: `${a.label} → ${b.label}`, value: '', rows, spoken: sentence(`${a.label} → ${b.label}`, ...rows.map((r) => `${r.name}: ${r.value}`)) }
  }
  const sp = lit ?? picks.at(-1)
  if (!sp) return undefined
  const p = pts[sp.i]!
  const quad = quadOf(p.x, p.y)
  const rows: Readout['rows'] = [
    { tone: 0, name: xn, value: fmt(p.x) },
    { tone: 1, name: yn, value: fmt(p.y) },
  ]
  return { kicker: p.label, value: quad, rows, note: p.detail, spoken: sentence(p.label, quad || undefined, ...rows.map((r) => `${r.name}: ${r.value}`), p.detail) }
}

/** A directed diagram node or edge: node shows subtitle and connections; edge shows source, target and label. */
function diagramRead(c: DiagramChart, s: Exploring): Readout | undefined {
  const spot = held(s)
  if (!spot || (spot.k !== 'node' && spot.k !== 'link')) return undefined
  const nodes = list(c.nodes).filter((n) => n && typeof n.id === 'string' && typeof n.label === 'string')
  const indexOf = new Map(nodes.map((n, i) => [n.id, i]))
  const edges = list(c.edges).filter((e) => e && indexOf.has(e.from) && indexOf.has(e.to) && e.from !== e.to)
  if (spot.k === 'link') {
    const e = edges[spot.i]
    if (!e) return undefined
    const a = nodes[indexOf.get(e.from)!]!.label
    const b = nodes[indexOf.get(e.to)!]!.label
    const kicker = `${a} → ${b}`
    return { kicker, value: e.label ?? '', rows: [], spoken: sentence(t('explorar.tramo', { from: a, to: b }), e.label) }
  }
  const nd = nodes[spot.i]
  if (!nd) return undefined
  const outs = edges.filter((e) => e.from === nd.id).map((e) => ({ dir: '→', name: nodes[indexOf.get(e.to)!]!.label, label: e.label ?? '' }))
  const ins = edges.filter((e) => e.to === nd.id).map((e) => ({ dir: '←', name: nodes[indexOf.get(e.from)!]!.label, label: e.label ?? '' }))
  const rels = [...outs, ...ins]
  const shown = rels.slice(0, 5)
  const rest = rels.length - shown.length
  const rows: Readout['rows'] = shown.map((r) => ({ tone: r.dir === '→' ? 1 : 4, name: `${r.dir} ${r.name}`, value: r.label }))
  if (rest > 0) rows.push({ tone: 5, name: t('visual.yMas', { n: rest }), value: '' })
  const kicker = nd.group ? `${nd.group} · ${nd.label}` : nd.label
  return { kicker, value: nd.subtitle ?? '', rows, spoken: sentence(kicker, nd.subtitle, ...shown.map((r) => `${r.dir} ${r.name}${r.label ? `: ${r.label}` : ''}`)) }
}
