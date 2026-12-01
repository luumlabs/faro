import { useId } from 'react'
import { paints } from '../../art/paint-data.ts'
import { EDGE, LINE, SUB_LINE, type DiagramLayout, type PlacedDiagramEdge, type PlacedDiagramGroup, type PlacedDiagramNode } from '../../components/chat/visual/diagram.ts'
import { textWidth } from '../../components/chat/visual/geometry.ts'
import { brushUnder, fieldWash, haloRings, headPath, looseShape, patchPath, pen, seedFor, shapePath } from '../../components/chat/visual/scheme.ts'
import type { Exploring } from '../../components/explore/state.ts'
import { PoolShape } from './Scheme.tsx'
import { tone } from './tone.ts'

/*
 * A directed diagram, drawn (components/chat/visual/diagram.ts): each node a shape (box, pill, diamond, circle) in the
 * hand of a pen, with the wash of its tone loose behind it, a little off and pooled, as a brush leaves it; each connector
 * a line of ink with the head of an arrow drawn by hand (dashed when it is), its words written beside it on a patch of
 * paper so no line runs through them; and each group a field of faint wash (the ground, in sand) that follows its members,
 * with its name in serif italics in a corner, written over the arrows on its patch, not a frame. A wash means a tone she
 * gave and nothing else: an untoned node is the faint sea; good is the sea loaded, warning the light, bad the rose.
 * `DiagramLight` thickens what the light is on, in the same lines, with a halo of light outside the node and, for what is
 * picked, a brush of ink under its words.
 */

const r1 = (v: number) => Math.round(v * 10) / 10

/** Where the block of text (the lines of the label and the subtitle) begins in its shape: centred on it. */
const top = (nd: PlacedDiagramNode) => nd.cy - (nd.lines.length * LINE + nd.subLines.length * SUB_LINE) / 2
/** The baseline of the last line of a node's words (its subtitle's, when it has one). */
const lastBase = (nd: PlacedDiagramNode) => (nd.subLines.length ? top(nd) + nd.lines.length * LINE + 9.8 + (nd.subLines.length - 1) * SUB_LINE : top(nd) + 10.85 + (nd.lines.length - 1) * LINE)

/** The outline of a node, the same in the picture and in its light. */
const outlineOf = (nd: PlacedDiagramNode, seed: number) => pen(shapePath(nd.shape, nd.x, nd.y, nd.w, nd.h), seedFor(seed, 'node', nd.i), { amount: 0.8 })
/** A connector and the head of its arrow. */
const lineOf = (e: PlacedDiagramEdge, seed: number) => pen(e.d, seedFor(seed, 'edge', e.i), { amount: 0.6, wave: 28 })
const headOf = (e: PlacedDiagramEdge, seed: number) => headPath(e.arrow, seedFor(seed, 'head', e.i))

/** The group whose field a point lies in, if any: a patch of paper over its wash takes the same wash, so it does not show. */
const fieldAt = (groups: readonly PlacedDiagramGroup[], x: number, y: number) => groups.find((g) => g.parts.some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h))

/**
 * The patch of paper under some words (an arrow's, or a group's name an arrow runs through): the words and a little air,
 * with a softer edge round it. Over the wash of a group's field it carries that wash too, or it would show as a paper
 * label stuck on it.
 */
function Patch({ x, y, w, h, field }: { x: number; y: number; w: number; h: number; field?: PlacedDiagramGroup }) {
  const [soft, solid] = [patchPath(x - 3, y - 3, w + 6, h + 6), patchPath(x, y, w, h)]
  return (
    <>
      <path className="pd-patch pd-patch-soft" d={soft} />
      <path className="pd-patch" d={solid} />
      {field && <path className={`pd-patch-wash pd-patch-soft ${tone(field.tone)}`} d={soft} />}
      {field && <path className={`pd-patch-wash ${tone(field.tone)}`} d={solid} />}
    </>
  )
}

/** The patch of paper under an arrow's words: as wide as they are written, with a little air. */
function Note({ e, groups }: { e: PlacedDiagramEdge; groups: readonly PlacedDiagramGroup[] }) {
  const lines = e.labelLines
  if (!lines?.length) return null
  // Serif italics are a hair narrower than the sans geometry.ts counts, so the patch is never short.
  const w = Math.max(...lines.map((l) => textWidth(l, EDGE))) * 0.96
  const x0 = e.anchor === 'end' ? e.lx - w : e.anchor === 'start' ? e.lx : e.lx - w / 2
  return (
    <g className="pd-note">
      {e.patched && <Patch x={x0 - 4} y={e.ly - 11} w={w + 8} h={15 + 13 * (lines.length - 1)} field={fieldAt(groups, e.lx, e.ly - 4)} />}
      {lines.map((line, k) => (
        <text key={k} className="pd-edge-name" x={e.lx} y={r1(e.ly + 13 * k)} textAnchor={e.anchor}>
          {line}
        </text>
      ))}
    </g>
  )
}

/** The name of a group, over the arrows (on its patch of paper when one runs where it is written, so none is drawn through a letter). */
function GroupName({ g }: { g: PlacedDiagramGroup }) {
  const w = textWidth(g.nameFit, EDGE + 0.5) * 0.96
  const x0 = g.anchor === 'end' ? g.lx - w : g.lx
  return (
    <g className="pd-group-label">
      {g.patched && <Patch x={x0 - 4} y={g.ly - 12} w={w + 8} h={16} field={g} />}
      <text className="pd-group-name" x={g.lx} y={g.ly} textAnchor={g.anchor}>
        {g.nameFit}
      </text>
    </g>
  )
}

/** The field of a group: faint wash that follows its members, with the pigment settled a little under each. */
function Field({ g, seed, paint }: { g: PlacedDiagramGroup; seed: number; paint: boolean }) {
  const cls = `${tone(g.tone)} pd-field`
  if (!paint) return <path className={`fill ${cls}`} d={g.parts.map((r) => `M${r.x} ${r.y}h${r.w}v${r.h}h${-r.w}Z`).join('')} />
  const wash = fieldWash(g.parts, seed)
  return (
    <g className={`pp-wash ${cls}`}>
      <path className="pp-body" d={wash.body} />
      <path className="pp-pool" d={wash.pool} />
    </g>
  )
}

export function DiagramPlot({ L, label, seed = 0, fresh }: { L: DiagramLayout; label: string; seed?: number; fresh?: boolean }) {
  const { W, H, nodes, edges, groups } = L
  // Washed where there is room and the paths stay in their budget (the wash, its pool and the outline of every node and field).
  const count = nodes.length + groups.length
  const perimeter = nodes.reduce((s, n) => s + 3 * (n.w + n.h), 0) + groups.reduce((s, g) => s + g.parts.reduce((t, r) => t + 3 * (r.w + r.h), 0), 0)
  const paint = count > 0 && paints(Math.min(...nodes.map((n) => n.h)), count, perimeter)

  return (
    <svg className="plot pd" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined}>
      {/* Each group, a field of faint wash that follows its members */}
      {groups.map((g, k) => (
        <g key={`g${k}`} className="pd-group">
          <Field g={g} seed={seedFor(seed, 'field', k)} paint={paint} />
        </g>
      ))}

      {/* The connectors, in ink, each with the head of its arrow */}
      <g className={`pd-edges${fresh ? ' pp-reveal' : ''}`}>
        {edges.map((e) => (
          <g key={`e${e.i}`} className="pd-edge-g">
            <path className={`pd-edge${e.dashed ? ' pd-dashed' : ''}`} d={lineOf(e, seed)} />
            <path className="pd-head" d={headOf(e, seed)} />
          </g>
        ))}
      </g>

      {/* The nodes: the wash a little off and pooled, the pen's one outline, and their words */}
      {nodes.map((nd) => (
        <g key={`n${nd.i}`} className={`pd-node${fresh ? ' pp-late' : ''}`}>
          <PoolShape d={looseShape(nd.shape, nd.x, nd.y, nd.w, nd.h)} seed={(seed + nd.i * 7919) >>> 0} n={nd.tone} paint={paint} className={`pd-wash${nd.told ? ' pd-told' : ''}`} />
          <path className="pd-outline" d={outlineOf(nd, seed)} />
          {nd.lines.map((line, k) => (
            <text key={k} className="pd-label" x={nd.cx} y={r1(top(nd) + 10.85 + k * LINE)} textAnchor="middle">
              {line}
            </text>
          ))}
          {nd.subLines.map((line, k) => (
            <text key={`s${k}`} className="pd-sub" x={nd.cx} y={r1(top(nd) + nd.lines.length * LINE + 9.8 + k * SUB_LINE)} textAnchor="middle">
              {line}
            </text>
          ))}
        </g>
      ))}

      {/* What is written on the arrows, and the names of the groups, over everything: nothing is ever drawn on top of it */}
      <g className={fresh ? 'pp-late' : undefined}>
        {edges.map((e) => (
          <Note key={`t${e.i}`} e={e} groups={groups} />
        ))}
        {groups.map((g, k) => (
          <GroupName key={`gn${k}`} g={g} />
        ))}
      </g>
    </svg>
  )
}

/** Highlights the focused node (and its incident arrows) or focused arrow (and its two endpoints) in thicker ink, the same lines. */
export function DiagramLight({ L, seen, seed = 0 }: { L: DiagramLayout; seen: Exploring; seed?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const spot = seen.lit?.spot ?? seen.picked.at(-1)
  if (!spot || (spot.k !== 'node' && spot.k !== 'link')) return null
  const litEdges = new Set<number>()
  const litNodes = new Set<number>()
  if (spot.k === 'node' && L.nodes[spot.i]) {
    litNodes.add(spot.i)
    for (const ei of [...(L.outs[spot.i] ?? []), ...(L.ins[spot.i] ?? [])]) litEdges.add(ei)
  } else if (spot.k === 'link' && L.edges[spot.i]) {
    litEdges.add(spot.i)
    litNodes.add(L.edges[spot.i]!.from)
    litNodes.add(L.edges[spot.i]!.to)
  }
  if (!litEdges.size && !litNodes.size) return null
  // The node the light is on (an arrow lit lights its two ends, and the halo is on neither): a halo of light outside its outline.
  const glow = spot.k === 'node' ? L.nodes[spot.i] : undefined
  const picked = seen.picked.map((p) => (p.k === 'node' ? L.nodes[p.i] : undefined)).filter((n): n is PlacedDiagramNode => !!n)
  return (
    <svg className="pl-cells pd-light" width={L.W} height={L.H} viewBox={`0 0 ${L.W} ${L.H}`} aria-hidden="true" focusable="false">
      <defs>
        {/* The house's brush: ink that begins and ends in nothing. */}
        <linearGradient id={`${uid}b`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
          <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
          <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
          <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {glow && (
        <g className="pd-halo">
          {haloRings(glow.shape, glow.x, glow.y, glow.w, glow.h).map((r, k) => (
            <path key={k} d={r.d} fillRule="evenodd" opacity={r.o} />
          ))}
        </g>
      )}
      {[...litEdges].map((ei) => {
        const e = L.edges[ei]!
        return (
          <g key={`le${ei}`}>
            <path className={`pd-edge-lit${e.dashed ? ' pd-dashed' : ''}`} d={lineOf(e, seed)} />
            <path className="pd-head-lit" d={headOf(e, seed)} />
          </g>
        )
      })}
      {[...litNodes].map((ni) => (
        <path key={`ln${ni}`} className="pd-focus" d={outlineOf(L.nodes[ni]!, seed)} />
      ))}
      {/* The words of a lit arrow are written again over its thick ink, on their patch: the ink never runs through them. The same for
          the name of a group that an arrow runs by (its patch is over the arrows, so it is here over the thick one). */}
      {[...litEdges].map((ei) => (
        <Note key={`lt${ei}`} e={L.edges[ei]!} groups={L.groups} />
      ))}
      {L.groups.map((g, k) => g.patched && <GroupName key={`gn${k}`} g={g} />)}
      {/* Picked: the brush of ink under its words, inside the node, no wider than they are: never on its outline or a corner. */}
      {picked.map((nd) => {
        const room = nd.shape === 'diamond' ? nd.w * 0.5 : nd.w - 20
        const wide = Math.min(room, Math.max(...nd.lines.map((l) => textWidth(l, 12 * 1.04)), ...nd.subLines.map((l) => textWidth(l, 11))))
        return <path key={`pk${nd.i}`} className="ex-brush pd-pick" d={brushUnder(nd.cx, r1(lastBase(nd) + 4.2), Math.max(16, wide), seedFor(seed, 'pick', nd.i))} stroke={`url(#${uid}b)`} />
      })}
    </svg>
  )
}
