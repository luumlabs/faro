import { useMemo } from 'react'
import { categoryLabels, formatValue } from '../../components/chat/visual/format.ts'
import { barPath } from '../../components/chat/visual/geometry.ts'
import { finite, lying } from '../../components/chat/visual/plot.ts'
import { seriesStyles } from '../../components/chat/visual/tones.ts'
import type { BarChart } from '../../components/chat/visual/types.ts'
import { t } from '../../i18n/index.ts'
import { Edge, shapeSeed, WashShape } from './Paint.tsx'

/** The same domain and ink as the axes. A missing observation has no mark; zero has an edge at the origin. */
export function CategoryBars({ chart, locale, seed, label }: { chart: BarChart; locale: string; seed: number; label: string }) {
  const [low, high] = useMemo(() => lying(chart, locale).domain, [chart, locale])
  const labels = useMemo(() => categoryLabels(chart.labels, locale), [chart.labels, locale])
  const styles = useMemo(() => seriesStyles(chart), [chart])
  const x = (value: number) => 1 + ((value - low) / (high - low || 1)) * 198
  const zero = x(0)
  const single = chart.series.length === 1
  return (
    <div className="pl-category-chart">
      {(single || chart.xLabel || chart.yLabel) && <p className="pl-category-key">{[chart.xLabel, chart.yLabel, single ? chart.series[0]?.name : undefined].filter((word, i, all) => word && all.indexOf(word) === i).join(' · ')}</p>}
      <div className="pl-category-scroll" role="group" tabIndex={0} aria-label={label}>
        <ol className="pl-category-list">
          {labels.map((category, i) => (
            <li key={i} data-highlight={chart.highlight && (chart.highlight === category || chart.highlight === chart.labels[i]) ? '' : undefined}>
              <span className="pl-category-name">{category}</span>
              <dl className="pl-category-series">
                {chart.series.map((series, j) => {
                  const value = series.values[i]
                  const end = finite(value) ? x(value) : zero
                  return (
                    <div key={j} className="pl-category-reading">
                      <dt className={single ? 'sr' : undefined}>{series.name}</dt>
                      <dd>
                        {finite(value) ? formatValue(value, chart, locale) : t('visual.sinDato')}
                        <svg className="plot pl-category-ink" viewBox="0 0 200 10" preserveAspectRatio="none" aria-hidden="true" focusable="false">
                          {low < 0 && high > 0 && <path className="base" d={`M${zero} 0v10`} />}
                          {finite(value) && <>
                            {value !== 0 && <WashShape d={barPath(Math.min(zero, end), 2, Math.abs(end - zero), 6, end >= zero ? 'right' : 'left', 1)} seed={shapeSeed(seed, i * chart.series.length + j)} n={styles[j]!.tone} paint={Math.abs(end - zero) >= 4} />}
                            <Edge x0={end} x1={end} y0={1} y1={9} />
                          </>}
                        </svg>
                      </dd>
                    </div>
                  )
                })}
              </dl>
            </li>
          ))}
        </ol>
      </div>
    </div>
  )
}
