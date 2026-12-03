import { t } from '../../../i18n/index.ts'
import { categoryLabels, formatShare, formatValue } from './format.ts'
import { kpiValue } from './data.ts'
import { flowModel } from './flow.ts'
import { finite, histogram, list } from './plot.ts'
import type { Chart, ValueFormat } from './types.ts'

/*
 * The sentence a screen reader says for a chart (diseno-visuales.md §4.1), instead of only «Gráfica: título»: what it
 * is about and what stands out. «Gasto por mes: 6 categorías. Lo más alto, 1.240 € en agosto; lo más bajo, 610 € en
 * julio.» Numbers in the visual's language, words in hers. Pure; every word comes out as text.
 */

type Named = { label: string; value: number }

/** The highest and the lowest of what has a value (the first of each when they tie). */
function extremes(items: Named[]): { max: Named; min: Named } | undefined {
  if (!items.length) return undefined
  let max = items[0]!
  let min = items[0]!
  for (const x of items) {
    if (x.value > max.value) max = x
    if (x.value < min.value) min = x
  }
  return { max, min }
}

function highLow(items: Named[], f: (v: number) => string): string {
  const e = extremes(items)
  if (!e || items.length < 2) return ''
  return t('visual.resumenMaxMin', { max: f(e.max.value), maxAt: e.max.label, min: f(e.min.value), minAt: e.min.label })
}

/** From the first value there is to the last: in percent when the first is not zero, else the difference. */
function firstToLast(items: Named[], f: (v: number, signed?: boolean) => string, locale: string): string {
  if (items.length < 2) return ''
  const a = items[0]!.value
  const b = items.at(-1)!.value
  const change = a ? formatValue(((b - a) / Math.abs(a)) * 100, { format: 'percent', decimals: Math.abs((b - a) / a) < 0.1 ? 1 : 0 }, locale, { signed: true }) : f(b - a, true)
  return t('visual.resumenDeA', { first: f(a), last: f(b), change })
}

export function summary(c: Chart, locale: string): string {
  const head = c.title || t('chat.grafica')
  const fmt = (vf: ValueFormat | undefined) => (v: number, signed = false) => formatValue(v, vf, locale, signed ? { signed: true } : {})
  const say = (count: string, detail = '') => `${head}: ${count}.${detail ? ` ${detail}` : ''}`
  try {
    switch (c.type) {
      case 'bar':
      case 'line':
      case 'area':
      case 'combo': {
        const labels = categoryLabels(list(c.labels).map(String), locale)
        const series = list(c.series).filter((x) => x && Array.isArray(x.values))
        const stacked = (c.type === 'bar' || c.type === 'area') && c.stacked === true && series.length > 1
        const count = t('visual.categorias', { n: labels.length })
        if ((c.type === 'bar' || c.type === 'combo') && !stacked && series.length > 1) {
          const readings = series.flatMap((s) => labels.flatMap((label, i) => {
            const value = s.values[i]
            return finite(value) ? [{ label: s.name ? `${label} (${s.name})` : label, value }] : []
          }))
          return say(count, highLow(readings, fmt(c)))
        }
        // A stack has one total per category. For a trend, follow one series across time.
        const values = labels.map((label, i) => {
          if (!stacked) return { label, value: series[0]?.values[i] }
          const there = series.map((x) => x.values[i]).filter(finite)
          return { label, value: there.length ? there.reduce((s, v) => s + v, 0) : null }
        })
        const items = values.filter((x): x is Named => finite(x.value))
        return say(count, c.type === 'line' || c.type === 'area' ? firstToLast(items, fmt(c), locale) : highLow(items, fmt(c)))
      }
      case 'histogram': {
        const m = histogram(c, locale)
        const items = m.rects.map((r) => ({ label: m.labels[r.i]!, value: r.to }))
        return say(t('visual.categorias', { n: m.labels.length }), highLow(items, (v) => formatValue(v, undefined, locale)))
      }
      case 'waterfall': {
        const steps = list(c.steps).filter((x) => x && typeof x.label === 'string')
        let run = 0
        for (const s of steps) if (!s.total && finite(s.value)) run += s.value
        const count = t('visual.categorias', { n: steps.length })
        return steps.length ? say(count, `${t('visual.acumulado')}: ${fmt(c)(run)}.`) : say(count)
      }
      case 'funnel':
      case 'pie':
      case 'donut': {
        const items = list(c.type === 'funnel' ? c.stages : c.slices).filter((x) => x && finite(x.value) && (c.type === 'funnel' || x.value > 0)).map((x) => ({ label: String(x.label), value: x.value }))
        const count = t('visual.categorias', { n: items.length })
        if (c.type === 'funnel') return say(count, firstToLast(items, fmt(c), locale))
        const total = items.reduce((s, x) => s + x.value, 0)
        const big = extremes(items)?.max
        return say(count, big ? t('visual.resumenPartes', { label: big.label, pct: formatShare(big.value, total, locale) }) : '')
      }
      case 'progress': {
        const items = list(c.items).filter((x) => x && finite(x.value) && finite(x.max))
        return say(t('visual.categorias', { n: items.length }), items.map((x) => `${x.label}: ${t('visual.resumenIndicador', { value: fmt(c)(x.value), max: fmt(c)(x.max) })}`).join(' '))
      }
      case 'gauge':
        // The goal is a tick on the dial that a screen reader cannot see: it says it in words.
        return `${head}: ${t('visual.resumenIndicador', { value: fmt(c)(c.value), max: fmt(c)(c.max) })}${finite(c.target) ? ` ${t('visual.resumenMeta', { value: fmt(c)(c.target) })}` : ''}`
      case 'scatter':
      case 'bubble':
        return say(t('visual.puntos', { n: list(c.series).reduce((n, x) => n + list(x?.points).filter((q) => q && finite(q.x) && finite(q.y)).length, 0) }))
      case 'heatmap': {
        const xs = list(c.x).map(String)
        const ys = list(c.y).map(String)
        const items = ys.flatMap((y, i) => xs.map((x, j) => ({ label: `${y}, ${x}`, value: c.values?.[i]?.[j] }))).filter((x): x is Named => finite(x.value))
        return say(t('visual.categorias', { n: xs.length * ys.length }), highLow(items, fmt(c)))
      }
      case 'radar':
        return say(t('visual.categorias', { n: list(c.axes).length }))
      case 'flow': {
        // How many flows, and the largest (the first of them when two are as large).
        const m = flowModel(c)
        const big = m.links.reduce<(typeof m.links)[number] | undefined>((best, l) => (!best || l.value > best.value ? l : best), undefined)
        return say(t('visual.flujos', { n: m.links.length }), big ? t('visual.resumenFlujo', { from: m.names[big.from]!, to: m.names[big.to]!, value: fmt(c)(big.value) }) : '')
      }
      case 'kpi':
        return `${head}: ${list(c.items)
          .map((k) => `${k.label}: ${kpiValue(k, locale)}`)
          .join('. ')}.`
      case 'tree': {
        let count = 0
        let depth = 0
        const walk = (n: typeof c.root | undefined, d: number) => {
          if (!n || typeof n.label !== 'string') return
          count++
          if (d > depth) depth = d
          if (Array.isArray(n.children)) for (const ch of n.children) walk(ch, d + 1)
        }
        walk(c.root, 1)
        const detail = c.root?.label ? t('visual.resumenArbol', { root: c.root.label }) : ''
        return say(`${t('visual.nodos', { n: count })}, ${t('visual.niveles', { n: depth })}`, detail)
      }
      case 'calendar':
        return say(t('visual.eventos', { n: list(c.events).length }))
      case 'quadrant':
        return say(t('visual.puntos', { n: list(c.points).filter((p) => p && finite(p.x) && finite(p.y)).length }))
      case 'diagram':
        return say(`${t('visual.nodos', { n: list(c.nodes).length })}, ${t('visual.conexiones', { n: list(c.edges).length })}`)
      default:
        return head
    }
  } catch {
    return head
  }
}
