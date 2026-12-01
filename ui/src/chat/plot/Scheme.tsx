import { pooled } from '../../components/chat/visual/scheme.ts'
import { tone } from './tone.ts'

/*
 * What the three schemes (Tree, Diagram, Quadrant) paint alike. The wash of a node: the water and the pigment that settled
 * in it (components/chat/visual/scheme.ts `pooled`), so the inside is uneven and no edge is a pale band round a flat fill;
 * plain washes (the class `fill`) where there are too many to paint within budget.
 */

/** One node's wash, in tone `n`: painted by the hand of a node when `paint`, precise otherwise. `className` goes on what is drawn. */
export function PoolShape({ d, seed, n, paint, className }: { d: string; seed: number; n: number; paint: boolean; className?: string }) {
  const cls = `${tone(n)}${className ? ` ${className}` : ''}`
  if (!paint || !d) return <path d={d} className={`fill ${cls}`} />
  const p = pooled(d, seed)
  return (
    <g className={`pp-wash ${cls}`}>
      <path className="pp-body" d={p.body} />
      <path className="pp-pool" d={p.pool} />
    </g>
  )
}
