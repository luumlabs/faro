import type { Chart, Cell, Column, ValueFormat } from './types.ts'
import { flowModel } from './flow.ts'
import { fichaOf } from './facts.ts'
import { routeStops, travelWords } from './route.ts'
import { skyWords, weatherDays } from './weather.ts'
import { categoryLabels, formatDateLabel, formatShare, formatValue } from './format.ts'
import { clockText } from '../../../fmt.ts'
import { withTotal } from '../../../../../shared/table-total.ts'
import { t as tx } from '../../../i18n/index.ts'

/*
 * Every chart as a plain table: what the conversation shows for a
 * chart until a drawn one takes its place, and what a screen reader gets either way. Its words are in the `chat`
 * catalog (`v…`).
 */

export interface DataTable {
  columns: string[]
  rows: string[][]
  /** Raw values for copying (numbers unformatted). */
  raw: (string | number | null)[][]
}

const STATUS: Record<string, string> = { done: tx('chat.vHecho'), doing: tx('chat.vEnCurso'), todo: tx('chat.vPendiente'), blocked: tx('chat.vBloqueado') }

export function cellText(v: Cell, col: Column | undefined, locale: string): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'boolean') return v ? tx('chat.vSi') : tx('chat.vNo')
  if (typeof v === 'number') {
    if (!col || col.format === 'text' || col.format === 'date') return formatValue(v, undefined, locale)
    return formatValue(v, col as ValueFormat, locale)
  }
  if (col?.format === 'date') return formatDateLabel(v, locale, 'short', true)
  return v
}

/** How many decimals a number needs, up to two (a cell that is not a number needs none). */
const decimalsOf = (v: Cell | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(2, (String(Math.round(v * 100) / 100).split('.')[1] ?? '').length) : 0)

export function chartTable(c: Chart, locale: string): DataTable {
  const f = (v: number | null | undefined, vf: ValueFormat = c) => formatValue(v ?? null, vf, locale)
  const make = (columns: string[], raw: (string | number | null)[][], fmt: (v: string | number | null, j: number) => string): DataTable => ({ columns, raw, rows: raw.map((r) => r.map((v, j) => fmt(v, j))) })
  const asIs = (v: string | number | null) => (v === null ? '—' : String(v))
  switch (c.type) {
    case 'bar':
    case 'line':
    case 'area':
    case 'combo': {
      const labels = categoryLabels(c.labels, locale)
      // With milestones, a column of them: a screen reader hears them too.
      const marks = Array.isArray(c.marks) ? c.marks.filter((m) => m && typeof m.at === 'string' && typeof m.label === 'string') : []
      const mark = (i: number) => marks.find((m) => m.at === c.labels[i] || m.at === labels[i])?.label ?? ''
      const n = c.series.length
      return make([c.xLabel ?? '', ...c.series.map((s) => s.name), ...(marks.length ? [tx('visual.vHito')] : [])], labels.map((l, i) => [l, ...c.series.map((s) => s.values[i] ?? null), ...(marks.length ? [mark(i)] : [])]), (v, j) => (j === 0 || j > n ? asIs(v) : f(v as number | null)))
    }
    case 'flow': {
      // Each flow once: from where, to where, how much, and its share of where it comes from.
      const m = flowModel(c)
      return make([tx('visual.vDe'), tx('visual.vA'), tx('chat.vValor'), tx('visual.vDelOrigen')], m.links.map((l) => [m.names[l.from]!, m.names[l.to]!, l.value, m.value[l.from] ? l.value / m.value[l.from]! : null]), (v, j) => (j < 2 ? asIs(v) : j === 2 ? f(v as number) : v === null ? '—' : formatShare(v as number, 1, locale)))
    }
    case 'pie':
    case 'donut':
    case 'funnel': {
      const items = c.type === 'funnel' ? c.stages : c.slices
      const total = items.reduce((n, s) => n + s.value, 0)
      const base = items[0]?.value ?? 0
      return make(['', tx('chat.vValor'), c.type === 'funnel' ? tx('chat.vDelInicio') : tx('chat.vParte')], items.map((s) => [s.label, s.value, c.type === 'funnel' ? (base ? s.value / base : null) : total ? s.value / total : null]), (v, j) => (j === 0 ? asIs(v) : j === 1 ? f(v as number) : v === null ? '—' : formatShare(v as number, 1, locale)))
    }
    case 'scatter3d':
    case 'bar3d':
    case 'line3d':
      return make([tx('chat.vSerie'), '', c.xLabel ?? 'x', c.yLabel ?? 'y', c.zLabel ?? 'z'], c.series.flatMap(s => s.points.map(p => [s.name, p.label ?? '', p.x, p.y, p.z])), (v, j) => j < 2 ? asIs(v) : f(v as number, {}))
    case 'scatter':
    case 'bubble': {
      const bubble = c.type === 'bubble'
      return make([tx('chat.vSerie'), '', c.xLabel ?? 'x', c.yLabel ?? 'y', ...(bubble ? [tx('chat.vTamano')] : [])], c.series.flatMap((s) => s.points.map((p) => [s.name, p.label ?? '', p.x, p.y, ...(bubble ? [p.size ?? null] : [])])), (v, j) => (j < 2 ? asIs(v) : j === 2 ? f(v as number, c.xFormat ?? {}) : j === 3 ? f(v as number) : formatValue(v as number, undefined, locale)))
    }
    case 'histogram':
      return make([c.xLabel ?? tx('chat.vIntervalo'), c.yLabel ?? tx('chat.vFrecuencia')], c.bins.map((b) => [`${f(b.from)} – ${f(b.to)}`, b.count]), (v, j) => (j === 0 ? asIs(v) : formatValue(v as number, undefined, locale)))
    case 'heatmap':
      return make(['', ...c.x], c.y.map((y, i) => [y, ...c.x.map((_, j) => c.values[i]?.[j] ?? null)]), (v, j) => (j === 0 ? asIs(v) : f(v as number | null)))
    case 'waterfall': {
      let run = 0
      const rows = c.steps.map((s) => {
        if (!s.total) run += s.value
        return [s.label, s.total ? null : s.value, run]
      })
      return make(['', tx('chat.vCambio'), tx('chat.vAcumulado')], rows, (v, j) => (j === 0 ? asIs(v) : j === 1 && v !== null ? formatValue(v as number, c, locale, { signed: true }) : f(v as number | null)))
    }
    case 'radar':
      return make(['', ...c.series.map((s) => s.name)], c.axes.map((a, i) => [a, ...c.series.map((s) => s.values[i] ?? null)]), (v, j) => (j === 0 ? asIs(v) : f(v as number | null)))
    case 'gauge':
      return make(['', tx('chat.vValor')], [[c.label ?? c.title ?? tx('chat.vValor'), c.value], [tx('chat.vMinimo'), c.min], [tx('chat.vMaximo'), c.max], ...(c.target !== undefined ? [[tx('chat.vMeta'), c.target] as [string, number]] : [])], (v, j) => (j === 0 ? asIs(v) : f(v as number)))
    case 'progress':
      return make(['', tx('chat.vValor'), tx('chat.vMeta'), tx('chat.vAvance')], c.items.map((it) => [it.label, it.value, it.max, it.max ? it.value / it.max : null]), (v, j) => (j === 0 ? asIs(v) : j === 3 ? (v === null ? '—' : formatShare(v as number, 1, locale)) : f(v as number)))
    case 'kpi':
      return {
        columns: ['', tx('chat.vValor'), tx('chat.vCambio')],
        raw: c.items.map((k) => [k.label, k.value, k.delta ?? null]),
        rows: c.items.map((k) => [k.label, kpiValue(k, locale), k.delta === undefined ? '—' : `${deltaText(k, locale)}${k.deltaLabel ? ` ${k.deltaLabel}` : ''}`]),
      }
    case 'table': {
      // Its last row is its total only when it adds up: a table kept from before the server made the row gets it here,
      // by the same rule (shared/table-total.ts); one the server already ended in its total is left as it is.
      const all = c.total ? withTotal(c.columns, c.rows, tx('visual.total')) : c.rows
      // A column of amounts reads with one number of decimals (19,00 € under 186,50 €), so its figures line up on the comma.
      const cols = c.columns.map((col, j) => {
        if (col.decimals !== undefined || (col.format !== undefined && col.format !== 'currency' && col.format !== 'decimal' && col.format !== 'number')) return col
        const d = Math.max(0, ...all.map((r) => decimalsOf(r[j])))
        // Money has cents or it has none: never a tenth of a euro.
        return d > 0 ? { ...col, decimals: col.format === 'currency' ? 2 : d } : col
      })
      // What a total row has no sum for is blank, not a dash: a dash says a value is missing.
      const last = c.total ? all.length - 1 : -1
      return { columns: c.columns.map((x) => x.label), raw: all.map((r) => r.map((v) => (typeof v === 'boolean' ? (v ? tx('chat.vSi') : tx('chat.vNo')) : v))), rows: all.map((r, i) => r.map((v, j) => (i === last && (v === null || v === undefined) ? '' : cellText(v, cols[j], locale)))) }
    }
    case 'timeline':
      return make([tx('chat.vFecha'), tx('chat.vEvento'), tx('chat.vDetalle')], c.events.map((e) => [e.date, e.title, e.detail ?? '']), (v, j) => (j === 0 ? formatDateLabel(String(v), locale, 'short', true) : asIs(v)))
    case 'comparison':
      return make(['', ...c.options.map((o) => o.name)], [[tx('chat.vAFavor'), ...c.options.map((o) => o.pros.join('; '))], [tx('chat.vEnContra'), ...c.options.map((o) => o.cons.join('; '))], ...c.criteria.map((cr) => [cr.label, ...cr.values.map((v) => (typeof v === 'boolean' ? (v ? tx('chat.vSi') : tx('chat.vNo')) : v))])], (v) => asIs(v))
    case 'steps':
      return make(['#', tx('chat.vPaso'), tx('chat.vEstado'), tx('chat.vDetalle')], c.items.map((s, i) => [i + 1, s.title, s.status ? STATUS[s.status]! : '', s.detail ?? '']), (v) => asIs(v))
    case 'calendar':
      return make([tx('chat.vDia'), tx('chat.vHora'), tx('chat.vEvento'), tx('chat.vLugar')], c.events.map((e) => [e.date, e.time ? `${clockText(e.time)}${e.end ? `–${clockText(e.end)}` : ''}` : tx('chat.vTodoElDia'), e.title, e.place ?? '']), (v, j) => (j === 0 ? formatDateLabel(String(v), locale, 'long') : asIs(v)))
    case 'links':
      return make([tx('chat.vNombre'), tx('chat.vDetalle'), tx('chat.vEnlace')], c.items.map((l) => [l.title, l.note ?? l.description ?? '', l.url]), (v) => asIs(v))
    case 'gallery':
      return make(['#', tx('chat.vDetalle')], c.images.map((g, i) => [g.label || i + 1, [g.caption, g.detail].filter(Boolean).join(' — ')]), (v) => asIs(v))
    case 'files':
      return make(['#', tx('chat.vNombre')], c.items.map((f, i) => [i + 1, f.name]), (v) => asIs(v))
    case 'tree': {
      const rows: (string | number | null)[][] = []
      const seen = new Set<unknown>()
      const walk = (n: typeof c.root, parent: string, depth: number) => {
        if (!n || typeof n !== 'object' || typeof n.label !== 'string' || seen.has(n) || depth > 6 || rows.length >= 120) return
        seen.add(n)
        rows.push([n.label, n.subtitle ?? '', parent])
        if (Array.isArray(n.children)) {
          for (const ch of n.children) walk(ch, n.label, depth + 1)
        }
      }
      walk(c.root, '', 1)
      return make([tx('chat.vNombre'), tx('chat.vDetalle'), tx('chat.vDependeDe')], rows, (v) => asIs(v))
    }
    case 'quadrant': {
      const pts = Array.isArray(c.points) ? c.points.filter((p) => p && typeof p.label === 'string' && Number.isFinite(p.x) && Number.isFinite(p.y)) : []
      const in0100 = pts.length > 0 && pts.every((p) => p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100)
      const xs = pts.map((p) => p.x)
      const ys = pts.map((p) => p.y)
      const midX = in0100 ? 50 : xs.length ? Math.min(...xs) / 2 + Math.max(...xs) / 2 : 50
      const midY = in0100 ? 50 : ys.length ? Math.min(...ys) / 2 + Math.max(...ys) / 2 : 50
      const quads = Array.isArray(c.quadrants) && c.quadrants.length === 4 ? c.quadrants : undefined
      const quadOf = (x: number, y: number) => (quads ? (y >= midY ? (x < midX ? quads[0]! : quads[1]!) : x < midX ? quads[2]! : quads[3]!) : '')
      const hasDetail = pts.some((p) => !!p.detail)
      const cols = [tx('chat.vNombre'), ...(quads ? [tx('visual.vCuadrante')] : []), c.xLabel || 'X', c.yLabel || 'Y', ...(hasDetail ? [tx('chat.vDetalle')] : [])]
      const xCol = quads ? 2 : 1
      const yCol = xCol + 1
      const raw = pts.map((p) => [p.label, ...(quads ? [quadOf(p.x, p.y)] : []), p.x, p.y, ...(hasDetail ? [p.detail ?? ''] : [])])
      return make(cols, raw, (v, j) => (j === xCol || j === yCol ? f(v as number, {}) : asIs(v)))
    }
    case 'diagram': {
      const nodes = Array.isArray(c.nodes) ? c.nodes.filter((n) => n && typeof n.id === 'string') : []
      const edges = Array.isArray(c.edges) ? c.edges.filter((e) => e && typeof e.from === 'string' && typeof e.to === 'string') : []
      const labelOf = new Map(nodes.map((n) => [n.id, n.label]))
      if (edges.length) {
        return make([tx('visual.vDe'), tx('visual.vA'), tx('visual.vEtiqueta')], edges.map((e) => [labelOf.get(e.from) ?? e.from, labelOf.get(e.to) ?? e.to, e.label ?? '']), (v) => asIs(v))
      }
      return make([tx('chat.vNombre'), tx('chat.vDetalle'), tx('visual.vGrupo')], nodes.map((n) => [n.label, n.subtitle ?? '', n.group ?? '']), (v) => asIs(v))
    }
    // A ficha, the weather and a journey are words already (chat/Facts.tsx, Weather.tsx, Route.tsx): as a table,
    // what each says, row by row.
    case 'facts':
      return make(['', tx('chat.vValor'), tx('chat.vDetalle')], fichaOf(c).facts.map((f) => [f.label, f.value, f.detail ?? '']), (v) => asIs(v))
    case 'weather':
      return make([tx('chat.vDia'), tx('visual.vCielo'), tx('visual.vMaxima'), tx('visual.vMinima'), tx('chat.vDetalle')], weatherDays(c, locale).map((d) => [d.name, skyWords(d.sky), d.high ?? '—', d.low ?? '—', d.note ?? '']), (v) => asIs(v))
    case 'route':
      return make([tx('chat.vHora'), tx('visual.vParada'), tx('chat.vLugar'), tx('visual.vComo'), tx('visual.vDuracion')], routeStops(c).map((s) => [s.time ?? '', s.title, s.place ?? '', s.leg?.by ? travelWords(s.leg.by) : '', s.leg?.duration ?? '']), (v) => asIs(v))
  }
}

/** A card's value with its own format. */
export function kpiValue(k: { value: number | string } & ValueFormat, locale: string): string {
  if (typeof k.value !== 'number') return k.value
  // A headline figure: no cents from a thousand up («2290 €», not «2290,40 €»).
  const f = k.format === 'currency' && k.decimals === undefined && Math.abs(k.value) >= 1000 ? { ...k, decimals: 0 } : k
  return formatValue(k.value, f, locale)
}

/** "+8,2 %" or "−120 €", in the card's units unless the delta is in percent. */
export function deltaText(k: { delta?: number; deltaFormat?: 'percent' | 'value' } & ValueFormat, locale: string): string {
  if (k.delta === undefined) return ''
  return k.deltaFormat === 'percent' ? formatValue(k.delta, { format: 'percent', decimals: Math.abs(k.delta) < 10 ? 1 : 0 }, locale, { signed: true }) : formatValue(k.delta, k, locale, { signed: true })
}

/** A change in words, for reading and not for adding up: «6,2 % menos», «220 € más», «sin cambios». The same units as `deltaText`, with no sign. */
export function deltaWords(k: { delta?: number; deltaFormat?: 'percent' | 'value' } & ValueFormat, locale: string): string {
  if (k.delta === undefined) return ''
  if (!k.delta) return tx('visual.deltaIgual')
  const size = Math.abs(k.delta)
  const amount = k.deltaFormat === 'percent' ? formatValue(size, { format: 'percent', decimals: size < 10 ? 1 : 0 }, locale) : formatValue(size, k, locale)
  return tx(k.delta > 0 ? 'visual.deltaMas' : 'visual.deltaMenos', { value: amount })
}

/** Whether a change is good news: up is good unless the card says otherwise. */
export function deltaTone(k: { delta?: number; goodWhen?: 'up' | 'down' | 'neutral' }): 'good' | 'bad' | 'neutral' {
  if (!k.delta || k.goodWhen === 'neutral') return 'neutral'
  return (k.delta > 0) === (k.goodWhen !== 'down') ? 'good' : 'bad'
}
