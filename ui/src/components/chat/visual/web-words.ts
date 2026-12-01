import { fit, textWidth, type Pt } from './geometry.ts'
import type { Box } from './labels.ts'

/*
 * The names of the series of a web, each written at its own outermost vertex (diseno-visuales.md §1.6): the colours
 * alone are a poor key where three washes overlap, so the reader can find «Cerca» and see whose spike it is. Each name
 * stands beside its vertex, inside its own spike when nothing is in the way and otherwise on the first side where it
 * touches nothing: no axis name, no other series' name, no vertex, and none of the polygons' edges. A series whose name has no place stays unnamed (the legend still says it). Pure:
 * the plot of chat/plot/Web.tsx draws what this places.
 */

/** The letter of a name (styles/plot.css), the air between it and its vertex, and how much wider the system's font runs than geometry.ts counts. */
const SIZE = 11
const AIR = 7
const WIDER = 1.2
/** The longest a name may be written: a longer one is cut. */
const LONGEST = 96
/**
 * Where a name may stand round its vertex, as turns from straight out, and whether it may cross the polygons' edges
 * there. In its own spike first, where the edges let it, and then, with the paper's halo to read by, over them (a name
 * that ends at its vertex belongs to it, where one past the ring would read as part of the axis' name); only then to
 * either side outside, and last straight out past the vertex.
 */
const STAGES: { turns: number[]; lines: boolean }[] = [
  { turns: [Math.PI, 2.6, -2.6, 2.2, -2.2], lines: false },
  { turns: [Math.PI, 2.6, -2.6, 2.2, -2.2], lines: true },
  { turns: [1.7, -1.7, 1.3, -1.3, 0.9, -0.9, 0.5, -0.5, 0], lines: false },
]

export interface WebWord {
  /** The series it names (its place among the series that are drawn). */
  j: number
  text: string
  x: number
  y: number
  anchor: 'start' | 'middle' | 'end'
}

/** The box the letters of a line of words take: 8 px over its baseline, 3 under it. */
const box = (x: number, y: number, w: number, anchor: WebWord['anchor']): Box => {
  const x0 = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2
  return { x0, x1: x0 + w, y0: y - 8, y1: y + 3 }
}

const touches = (a: Box, b: Box) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0

/** What the placement needs of a web: the room, the middle, how to find a point, and where each series has gone. */
export interface WebRoom {
  W: number
  H: number
  cx: number
  cy: number
  at: (i: number, k: number) => Pt
  /** Each series' name and how far along each spoke it reaches (0…1; none for what is missing). */
  series: { name: string; reach: number[] }[]
  /** The boxes of the words already written (the axes' names). */
  taken: readonly Box[]
}

/** How far along its spoke a series reaches furthest, and on which spoke (the first, if two tie). */
export function outermost(reach: readonly number[]): { i: number; k: number } | undefined {
  let best: { i: number; k: number } | undefined
  reach.forEach((k, i) => {
    if (k > 0.02 && (!best || k > best.k + 1e-9)) best = { i, k }
  })
  return best
}

/** Where each series' name goes, in the order of the series; the ones with no place left out. */
export function placeWebNames(o: WebRoom): WebWord[] {
  const { W, H, cx, cy, at } = o
  // What a name must not touch: the other words (the axes' names with a line of air over and under them, so a series'
  // name never stands under one as if it were its second line), every vertex and, in short stretches, every polygon's edges.
  const taken: Box[] = o.taken.map((b) => ({ ...b, y0: b.y0 - 9, y1: b.y1 + 9 }))
  const spots: Pt[] = []
  for (const s of o.series) {
    const pts = s.reach.map((k, i) => at(i, k))
    pts.forEach((p, i) => {
      spots.push(p)
      const q = pts[(i + 1) % pts.length]!
      const n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 4))
      for (let f = 1; f < n; f++) spots.push([p[0] + ((q[0] - p[0]) * f) / n, p[1] + ((q[1] - p[1]) * f) / n])
    })
  }
  const dots: Box[] = spots.map(([x, y]) => ({ x0: x - 2, x1: x + 2, y0: y - 2, y1: y + 2 }))
  // The same, but only the vertices: what a name may cross when there is no way round (a polygon's edge under paper's halo).
  const corners: Box[] = o.series.flatMap((s) => s.reach.map((k, i) => at(i, k))).map(([x, y]) => ({ x0: x - 2, x1: x + 2, y0: y - 2, y1: y + 2 }))
  const out: WebWord[] = []
  o.series.forEach((s, j) => {
    const name = s.name.trim()
    if (!name) return
    const text = fit(name, SIZE, LONGEST)
    const w = textWidth(text, SIZE) * WIDER
    // Where it reaches furthest: the spokes that tie for it (a name is at its outermost vertex, never at an inner one).
    const best = Math.max(0, ...s.reach)
    const spokes = s.reach.map((k, i) => ({ i, k })).filter((q) => q.k > 0.02 && q.k >= best - 0.01).sort((a, b) => a.i - b.i)
    for (const stage of STAGES) {
      for (const { i, k } of spokes) {
        const [vx, vy] = at(i, k)
        const away = Math.atan2(vy - cy, vx - cx)
        // The vertex itself is not an obstacle to its own name; every other is.
        const here = (d: Box) => Math.abs((d.x0 + d.x1) / 2 - vx) < 0.5 && Math.abs((d.y0 + d.y1) / 2 - vy) < 0.5
        for (const turn of stage.turns) {
          const px = vx + AIR * Math.cos(away + turn)
          const py = vy + AIR * Math.sin(away + turn)
          const dx = px - vx
          const anchor: WebWord['anchor'] = dx > 3 ? 'start' : dx < -3 ? 'end' : 'middle'
          // A point on the circle is where the words begin (or end): the centre of their height is level with it.
          const y = py + 3.5
          const b = box(px, y, w, anchor)
          const free = b.x0 >= 2 && b.x1 <= W - 2 && b.y0 >= 2 && b.y1 <= H - 2 && !taken.some((t) => touches(b, t)) && !(stage.lines ? corners : dots).some((d) => touches(b, d) && !here(d))
          if (!free) continue
          out.push({ j, text, x: Math.round(px * 10) / 10, y: Math.round(y * 10) / 10, anchor })
          taken.push(b)
          return
        }
      }
    }
  })
  return out
}
