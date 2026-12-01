import { useId, type CSSProperties } from 'react'
import { paints } from '../../art/paint-data.ts'
import { brushPath, brushUnder, haloRings, looseShape, pen, seedFor, shapePath, underline } from '../../components/chat/visual/scheme.ts'
import { textWidth } from '../../components/chat/visual/geometry.ts'
import { TREE, treePath, treeTone, type TreeFlatNode, type TreeLayout } from '../../components/chat/visual/tree.ts'
import type { Exploring } from '../../components/explore/state.ts'
import { shapeSeed, WashShape } from './Paint.tsx'
import { PoolShape } from './Scheme.tsx'

/*
 * A hierarchy / mind map / org chart, drawn (components/chat/visual/tree.ts): what branches is a blot of wash with the
 * outline of a pen round it, a little off, as a brush leaves it; what ends a branch is only its name on a short line of
 * ink; and the root is no box either: its name in serif, as a title, with the brush a title has under it. A wash means a
 * tone she gave and nothing else: every branch is the same faint sea, and the tone she gave one (or a leaf) is its wash,
 * loaded (a leaf wears it as a stroke under its name). The branches are ink, one hand for all of them, so where two share
 * a stretch (the thread of an outline) they are one line. Its light (`TreeLight`) thickens the way from the root to the
 * name under it, in the same lines, and a halo of light round what it is on, outside its outline, never behind its words.
 */

/** The outline of a blot, the same in the picture and in its light. */
const outlineOf = (nd: TreeFlatNode, seed: number) => pen(shapePath('blot', nd.x, nd.y, nd.w, nd.h), seedFor(seed, 'node', nd.i), { amount: 0.8 })
/** What a leaf stands on. */
const ruleOf = (nd: TreeFlatNode, seed: number) => (nd.rule ? pen(underline(nd.rule.x0, nd.rule.x1, nd.rule.y), seedFor(seed, 'rule', nd.i), { amount: 0.5 }) : '')
/** What the root's name stands on when it is lit: the line a leaf has, under its last line. */
const titleRuleOf = (nd: TreeFlatNode, seed: number) => (nd.brush ? pen(underline(nd.brush.x + 3, nd.brush.x + nd.brush.w - 10, nd.brush.y + 4.2), seedFor(seed, 'rule', nd.i), { amount: 0.5 }) : '')
/** One hand draws every branch of a tree: its stretches that coincide, coincide. */
const branchOfEdge = (d: string, seed: number) => pen(d, seedFor(seed, 'branch', 0), { amount: 0.6 })

export function TreePlot({ L, label, seed = 0, fresh }: { L: TreeLayout; label: string; seed?: number; fresh?: boolean }) {
  const { W, H, nodes, edges } = L
  const blots = nodes.filter((n) => n.kind === 'branch')
  const brushes = nodes.filter((n) => (n.kind === 'leaf' && n.tone) || n.kind === 'root')
  const count = blots.length + brushes.length
  // Washed where there is room and the paths stay in their budget: the blots, outline and wash, and the strokes under names.
  const perimeter = blots.reduce((s, n) => s + 3 * (n.w + n.h), 0) + brushes.reduce((s, n) => s + 2 * (n.w + 10), 0)
  const paint = count > 0 && paints(Math.min(...[...blots.map((n) => n.h), ...brushes.map(() => 9)]), count, perimeter)
  const textX = (nd: TreeFlatNode) => (nd.kind === 'leaf' && L.dir === 'LR' ? nd.x + 5 : nd.cx)
  const anchor = (nd: TreeFlatNode) => (nd.kind === 'leaf' && L.dir === 'LR' ? 'start' : 'middle')

  return (
    <svg className="plot pt" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined} data-form={L.outline ? 'outline' : L.dir}>
      <g className={`pt-branches${fresh ? ' pp-reveal' : ''}`}>
        {edges.map((e, k) => (
          <path key={`e${k}`} className="pt-edge" data-depth={Math.min(e.depth, 4)} d={branchOfEdge(e.d, seed)} />
        ))}
      </g>
      {nodes.map((nd, idx) => {
        const delay = { '--i': Math.min(idx, 12) } as CSSProperties
        const tn = treeTone(nd.tone)
        const key = shapeSeed(seed, nd.i)
        if (nd.kind === 'leaf') {
          return (
            <g key={`n${nd.i}`} className={`pt-node pt-leaf${fresh ? ' pp-late' : ''}`} style={delay}>
              {nd.tone && nd.rule && <WashShape d={brushPath(nd.rule.x0 - 3, nd.rule.y - 9, nd.w + 6, 12)} seed={key} n={tn} paint={paint} className="pt-brush" />}
              <path className="pt-rule" d={ruleOf(nd, seed)} />
              {nd.lines.map((line, k) => (
                <text key={k} className="pt-leaf-name" x={textX(nd)} y={nd.base[k]} textAnchor={anchor(nd)}>
                  {line}
                </text>
              ))}
              {nd.subLines.map((line, k) => (
                <text key={`s${k}`} className="pt-sub" x={textX(nd)} y={nd.subBase[k]} textAnchor={anchor(nd)}>
                  {line}
                </text>
              ))}
            </g>
          )
        }
        const root = nd.kind === 'root'
        return (
          <g key={`n${nd.i}`} className={`pt-node pt-${nd.kind}${fresh ? ' pp-late' : ''}`} style={delay}>
            {root ? (
              nd.brush && <WashShape d={brushPath(nd.brush.x, nd.brush.y, nd.brush.w, nd.brush.h)} seed={key} n={2} paint={paint} className="pt-title" />
            ) : (
              <>
                <PoolShape d={looseShape('blot', nd.x, nd.y, nd.w, nd.h)} seed={key} n={tn} paint={paint} className={`pt-wash${nd.tone ? ' pt-told' : ''}`} />
                <path className="pt-outline" d={outlineOf(nd, seed)} />
              </>
            )}
            {nd.lines.map((line, k) => (
              <text key={k} className={root ? 'pt-root-name' : 'pt-name'} x={nd.cx} y={nd.base[k]} textAnchor="middle">
                {line}
              </text>
            ))}
            {nd.subLines.map((line, k) => (
              <text key={`s${k}`} className="pt-sub" x={nd.cx} y={nd.subBase[k]} textAnchor="middle">
                {line}
              </text>
            ))}
          </g>
        )
      })}
    </svg>
  )
}

/** The way from the root to what the light is on, thickened in the same ink; the node it is on, outlined again with a halo of light outside it; and the brush of what is picked, under its name. */
export function TreeLight({ L, seen, seed = 0 }: { L: TreeLayout; seen: Exploring; seed?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const spot = seen.lit?.spot ?? seen.picked.at(-1)
  if (!spot || spot.k !== 'node') return null
  const active = L.nodes[spot.i]
  if (!active) return null
  const lineage = treePath(L, active.i)
  const children = new Set(active.children)
  const litEdges = L.edges.filter((e) => (lineage.has(e.from) && lineage.has(e.to)) || (e.from === active.i && children.has(e.to)))
  const picked = seen.picked.map((p) => (p.k === 'node' ? L.nodes[p.i] : undefined)).filter((n): n is TreeFlatNode => !!n && n.kind === 'branch')
  return (
    <svg className="pl-cells pt-light" width={L.W} height={L.H} viewBox={`0 0 ${L.W} ${L.H}`} aria-hidden="true" focusable="false">
      <defs>
        {/* The house's brush: ink that begins and ends in nothing. */}
        <linearGradient id={`${uid}b`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
          <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
          <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
          <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {active.kind === 'branch' && (
        <g className="pt-halo">
          {haloRings('blot', active.x, active.y, active.w, active.h).map((r, k) => (
            <path key={k} d={r.d} fillRule="evenodd" opacity={r.o} />
          ))}
        </g>
      )}
      {litEdges.map((e, k) => (
        <path key={`le${k}`} className="pt-edge-lit" d={branchOfEdge(e.d, seed)} />
      ))}
      {active.kind === 'leaf' ? <path className="pt-focus pt-focus-rule" d={ruleOf(active, seed)} /> : active.kind === 'root' ? <path className="pt-focus pt-focus-rule" d={titleRuleOf(active, seed)} /> : <path className="pt-focus" d={outlineOf(active, seed)} />}
      {picked.map((nd) => {
        // Inside the blot, under the last line of its words, no wider than they are: never on its outline.
        const last = nd.subLines.length ? nd.subBase.at(-1)! : nd.base.at(-1)!
        const wide = Math.min(nd.w - 20, Math.max(...nd.lines.map((l) => textWidth(l, TREE.label * 1.04)), ...nd.subLines.map((l) => textWidth(l, TREE.sub))))
        return <path key={`pk${nd.i}`} className="ex-brush pt-pick" d={brushUnder(nd.cx, last + 4.2, Math.max(16, wide), seedFor(seed, 'pick', nd.i))} stroke={`url(#${uid}b)`} />
      })}
    </svg>
  )
}
