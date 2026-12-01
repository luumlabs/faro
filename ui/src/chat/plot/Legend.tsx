import { useId } from 'react'
import { DROP, PEN } from '../../art/drop.ts'
import { hatched } from '../../components/chat/visual/tones.ts'
import { t } from '../../i18n/index.ts'
import { tone } from './tone.ts'

/*
 * The legend: each series' words with a drop of its paint before them (one shape, shaken once, never a square), and,
 * for the parts of a whole, what each one weighs (diseno-visuales.md §1.2). With several series it can be touched:
 * each name is a button, and pressing it leaves that series alone (the rest retire to .38); pressing it again brings
 * them all back. On the Mac a cursor over a name shows it alone without fixing it. The words are the series' own
 * names: text nodes, never markup.
 */

export interface LegendItem {
  label: string
  tone: number
  /** It is drawn as a shape (a wash), not as a line or a dot: in ink or faint ink, its drop is the ink diluted. */
  shape?: boolean
  /** What a part weighs: its value and its share. */
  value?: string
}

/** One drop of paint: its tone (and the pen hatch of a later lap, clipped to the drop itself). */
function Drop({ it }: { it: LegendItem }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '')
  const pen = hatched(it.tone)
  return (
    <svg className={`pl-drop ${tone(it.tone)}${it.shape ? ' pl-shape' : ''}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={DROP} />
      {pen && (
        <>
          <clipPath id={id}>
            <path d={DROP} />
          </clipPath>
          <path className="pl-pen" d={PEN} clipPath={`url(#${id})`} />
        </>
      )}
    </svg>
  )
}

export function Legend({ items, solo, onSolo, onPeek, lit }: { items: LegendItem[]; solo?: number; onSolo?: (i: number | undefined) => void; onPeek?: (i: number | undefined) => void; lit?: number }) {
  if (!items.length) return null
  return (
    <ul className="plot-legend" data-solo={solo !== undefined ? '' : undefined}>
      {items.map((it, i) => {
        const body = (
          <>
            <Drop it={it} />
            <span className="pl-name">{it.label}</span>
            {it.value && <span className="num">{it.value}</span>}
          </>
        )
        return (
          <li key={i} data-lit={lit === i ? '' : undefined} data-off={solo !== undefined && solo !== i ? '' : undefined}>
            {onSolo ? (
              <button
                type="button"
                className="pl-key"
                aria-pressed={solo === i}
                title={solo === i ? t('visual.todasLasSeries') : t('visual.soloSerie', { name: it.label })}
                onClick={() => onSolo(solo === i ? undefined : i)}
                onPointerEnter={(e) => e.pointerType === 'mouse' && onPeek?.(i)}
                onPointerLeave={(e) => e.pointerType === 'mouse' && onPeek?.(undefined)}
              >
                {body}
              </button>
            ) : (
              body
            )}
          </li>
        )
      })}
    </ul>
  )
}
