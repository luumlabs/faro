import { useId } from 'react'
import { paints } from '../../art/paint-data.ts'
import { FLOW, type FlowLayout, type FlowModel } from '../../components/chat/visual/flow.ts'
import { formatValue } from '../../components/chat/visual/format.ts'
import { fit, textWidth } from '../../components/chat/visual/geometry.ts'
import type { FlowChart } from '../../components/chat/visual/types.ts'
import type { Spot } from '../../components/explore/hits.ts'
import type { Exploring } from '../../components/explore/state.ts'
import { shapeSeed, WashShape } from './Paint.tsx'

/*
 * A flow, drawn (diseno-visuales.md §1.6): its names in columns, each with a stroke of ink 3 px wide as tall as what
 * goes through it, and its flows as water between them, painted washes in the tone of the column they leave (sea,
 * light, rose, sand), so where water crosses water it runs deeper. Where everything goes is
 * components/chat/visual/flow.ts; the names are text nodes beside their ink, with a paper edge over the water.
 *
 * Its light (FlowLight) is its own, because water is not a band nor a slice: the flow under the light (or every flow
 * of the name under it) is lit by the lighthouse's beam from where she points, the rest of the water retires under
 * paper, and what is picked gets its brush of ink. The kit's own layers stand aside for it (styles/plot-light.css).
 */

/** The letter of a name and of its value (styles/plot-paint.css .pf-name, .pf-v). */
const NAME = 12
const VALUE = 11

export interface FlowWords {
  name: string
  value: string
}

/** What is written beside each name: the name itself and what goes through it, in the visual's language. */
export function flowWords(c: FlowChart, m: FlowModel, locale: string): FlowWords[] {
  return m.names.map((name, i) => ({ name, value: formatValue(m.value[i]!, c, locale, { compact: true }) }))
}

/** How wide the words beside a name are, in pixels. */
export const wordsWidth = (w: FlowWords) => textWidth(w.name, NAME) + textWidth(` ${w.value}`, VALUE)

/** The words a name keeps in its room: all of them, its name alone, or its name cut. */
function shown(w: FlowWords, room: number): { name: string; value?: string; width: number } {
  if (wordsWidth(w) <= room) return { name: w.name, value: w.value, width: wordsWidth(w) }
  const name = fit(w.name, NAME, room)
  return { name, width: textWidth(name, NAME) }
}

/** Where a name's words stand: their left and right edges and their baseline. */
function wordsBox(L: FlowLayout, words: FlowWords[], i: number) {
  const nd = L.nodes[i]!
  const { width } = shown(words[i]!, nd.room)
  const x0 = nd.side === 'left' ? nd.x - 5 - width : nd.x + FLOW.nodeW + 5
  return { x0, x1: x0 + width, base: nd.mid + 4 }
}

export function FlowPlot({ L, words, label, seed = 0, fresh }: { L: FlowLayout; words: FlowWords[]; label: string; seed?: number; fresh?: boolean }) {
  const { W, H, nodes, ribbons } = L
  // The water is painted where it is wide enough, as long as the whole flow stays within its budget of paths.
  const wide = ribbons.filter((r) => r.w >= 6)
  const paint = wide.length > 0 && paints(6, wide.length, wide.reduce((n, r) => n + 2.3 * (r.x1 - r.x0) + 2 * r.w, 0))
  return (
    <svg className="plot pf" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined}>
      <g className={`pf-water${fresh ? ' pp-reveal' : ''}`}>
        {ribbons.map((r) => (
          <WashShape key={r.link} d={r.d} seed={shapeSeed(seed, r.link)} n={r.tone} paint={paint && r.w >= 6} className="pf-ribbon" />
        ))}
      </g>
      {nodes.map((nd, i) => (
        <rect key={`n${i}`} className={`pf-node${fresh ? ' pp-late' : ''}`} x={nd.x} y={Math.round(nd.y0 * 10) / 10} width={FLOW.nodeW} height={Math.max(1, Math.round((nd.y1 - nd.y0) * 10) / 10)} rx={1} />
      ))}
      <Names L={L} words={words} fresh={fresh} />
    </svg>
  )
}

/** The names beside their ink, with their value when it fits: text nodes with a paper edge over the water. */
function Names({ L, words, fresh }: { L: FlowLayout; words: FlowWords[]; fresh?: boolean }) {
  return (
    <>
      {L.nodes.map((nd, i) => {
        const w = shown(words[i]!, nd.room)
        if (!w.name || w.name === '…') return null
        const left = nd.side === 'left'
        return (
          <text key={`t${i}`} className={`value pf-name${fresh ? ' pp-late' : ''}`} x={left ? nd.x - 5 : nd.x + FLOW.nodeW + 5} y={nd.mid + 4} textAnchor={left ? 'end' : 'start'}>
            {w.name}
            {w.value && <tspan className="pf-v">{` ${w.value}`}</tspan>}
          </text>
        )
      })}
    </>
  )
}

const r1 = (v: number) => Math.round(v * 10) / 10

/** The middle line of a flow's water, from its source to its target. */
function middle(r: FlowLayout['ribbons'][number]): string {
  const xm = r1((r.x0 + r.x1) / 2)
  const [a, b] = [r1(r.sy + r.w / 2), r1(r.ty + r.w / 2)]
  return `M${r1(r.x0)} ${a}C${xm} ${a} ${xm} ${b} ${r1(r.x1)} ${b}`
}

/** What a spot lights: a flow and its two names, or a name and every flow of it. */
function reach(L: FlowLayout, s: Spot | undefined, into: { ribbons: Set<number>; nodes: Set<number> }) {
  if (!s) return
  if (s.k === 'link' && L.ribbons[s.i]) {
    into.ribbons.add(s.i)
    into.nodes.add(L.ribbons[s.i]!.from)
    into.nodes.add(L.ribbons[s.i]!.to)
  } else if (s.k === 'node' && L.nodes[s.i]) {
    into.nodes.add(s.i)
    for (const j of [...L.outs[s.i]!, ...L.ins[s.i]!]) into.ribbons.add(j)
  }
}

/**
 * The light over a flow, in three layers like the kit's (explore/Light.tsx): paper over the water that is not being
 * looked at (and over the ink of its names); the lighthouse's beam on what is, in its own <svg> with
 * var(--light-blend) (multiply by day, screen by night); and on top the ink: the names again (words are never retired
 * nor tinted), the brush of what is picked and, with the keys, the ring of --lamp round what they are on.
 */
export function FlowLight({ L, words, seen }: { L: FlowLayout; words: FlowWords[]; seen: Exploring }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const lit = seen.lit?.spot
  const main = lit ?? seen.picked.at(-1)
  if (!main) return null
  const on = { ribbons: new Set<number>(), nodes: new Set<number>() }
  reach(L, lit, on)
  for (const p of seen.picked) reach(L, p, on)
  const beam = { ribbons: new Set<number>(), nodes: new Set<number>() }
  reach(L, main, beam)
  const { W, H, nodes, ribbons } = L
  // Where the beam comes from: the middle of the flow, or the name, and how far it reaches.
  const centre =
    main.k === 'link' && ribbons[main.i]
      ? (() => {
          const r = ribbons[main.i]!
          const x = (r.x0 + r.x1) / 2
          return { x, y: (r.sy + r.ty) / 2 + r.w / 2, r: (r.x1 - r.x0) / 2 + 28 }
        })()
      : main.k === 'node' && nodes[main.i]
        ? (() => {
            const nd = nodes[main.i]!
            const far = Math.max(40, ...[...beam.ribbons].map((j) => Math.max(Math.abs(ribbons[j]!.x0 - nd.x), Math.abs(ribbons[j]!.x1 - nd.x))))
            return { x: nd.x + FLOW.nodeW / 2, y: (nd.y0 + nd.y1) / 2, r: far + 12 }
          })()
        : undefined
  const held = !lit
  const key = seen.lit?.by === 'key'
  const box = (i: number) => {
    const nd = nodes[i]!
    const wb = wordsBox(L, words, i)
    return { x0: Math.min(nd.x, wb.x0) - 4, x1: Math.max(nd.x + FLOW.nodeW, wb.x1) + 4, y0: Math.min(nd.y0, nd.mid - 8) - 3, y1: Math.max(nd.y1, nd.mid + 7) + 3 }
  }
  const picked = seen.picked.filter((p): p is { k: 'link' | 'node'; i: number } => (p.k === 'link' && !!ribbons[p.i]) || (p.k === 'node' && !!nodes[p.i]))
  return (
    <>
      <svg className="pl-flow pl-flow-veil" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <defs>
          <mask id={`${uid}m`} maskUnits="userSpaceOnUse" x={0} y={0} width={W} height={H}>
            <rect x={0} y={0} width={W} height={H} fill="#fff" />
            {[...on.ribbons].map((j) => (
              <path key={j} d={ribbons[j]!.d} fill="#000" />
            ))}
          </mask>
        </defs>
        <g className="pf-paper" mask={`url(#${uid}m)`}>
          {ribbons.map((r) => (on.ribbons.has(r.link) ? null : <path key={r.link} d={r.d} />))}
          {nodes.map((nd, i) => (on.nodes.has(i) ? null : <rect key={`n${i}`} x={nd.x - 1} y={nd.y0 - 1} width={FLOW.nodeW + 2} height={Math.max(1, nd.y1 - nd.y0) + 2} />))}
        </g>
      </svg>
      {centre && (
        <svg className="pl-flow pl-flow-light" data-held={held ? '' : undefined} width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
          <defs>
            <radialGradient id={`${uid}b`} cx={r1(centre.x)} cy={r1(centre.y)} r={r1(centre.r)} gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0.85" />
              <stop offset="0.55" stopColor="var(--wash-light)" stopOpacity="0.22" />
              <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={`${uid}g`} cx={r1(centre.x)} cy={r1(centre.y)} r={11} gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0.85" />
              <stop offset="0.55" stopColor="var(--wash-light)" stopOpacity="0.22" />
              <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
            </radialGradient>
          </defs>
          <g className="pf-beam">
            {[...beam.ribbons].map((j) => (
              <path key={j} d={ribbons[j]!.d} fill={`url(#${uid}b)`} />
            ))}
            {main.k === 'node' && <circle cx={r1(centre.x)} cy={r1(centre.y)} r={11} fill={`url(#${uid}g)`} />}
          </g>
        </svg>
      )}
      <svg className="pl-flow pl-flow-ink" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        {/* The names again, over the paper and the light: words are never retired nor tinted. */}
        <Names L={L} words={words} />
        <defs>
          {picked.map((p, k) => {
            const [x0, x1] = p.k === 'link' ? [ribbons[p.i]!.x0, ribbons[p.i]!.x1] : [wordsBox(L, words, p.i).x0, wordsBox(L, words, p.i).x1]
            return (
              <linearGradient key={k} id={`${uid}p${k}`} gradientUnits="userSpaceOnUse" x1={r1(x0)} x2={r1(Math.max(x0 + 1, x1))} y1={0} y2={0}>
                <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
                <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
                <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
                <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
              </linearGradient>
            )
          })}
        </defs>
        {picked.map((p, k) => {
          // Picked: a brush of ink along the middle of the water, or under the name's words.
          if (p.k === 'link') return <path key={k} className="pf-brush" d={middle(ribbons[p.i]!)} stroke={`url(#${uid}p${k})`} />
          const wb = wordsBox(L, words, p.i)
          return <rect key={k} className="ex-brush" x={r1(wb.x0)} y={r1(wb.base + 3)} width={r1(Math.max(14, wb.x1 - wb.x0))} height={2.5} rx={1.25} fill={`url(#${uid}p${k})`} />
        })}
        {key && lit?.k === 'link' && ribbons[lit.i] && <path className="ex-ring pf-ring" d={ribbons[lit.i]!.d} />}
        {key &&
          lit?.k === 'node' &&
          nodes[lit.i] &&
          (() => {
            const b = box(lit.i)
            return <rect className="ex-ring" x={r1(b.x0)} y={r1(b.y0)} width={r1(b.x1 - b.x0)} height={r1(b.y1 - b.y0)} rx={6} />
          })()}
      </svg>
    </>
  )
}
