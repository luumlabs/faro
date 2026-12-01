import { fit, textWidth } from './geometry.ts'
import type { Box } from './labels.ts'

/*
 * The words of the points of a scatter or a bubble chart: each point that has a label says it, where it touches
 * nothing. A bubble big enough holds its words inside; otherwise they stand beside it (to its right, to its left, over
 * it, under it), cut to the room that is left when they would not fit. Never over other words, never over another
 * point, never outside the plot: a point whose words have no place stays unnamed (the light and the ficha still say
 * it). Pure: the plot of chat/plot/Dots.tsx draws what this places.
 */

/** A point as the words see it: where it is, how big, and what it is called. */
export interface Spot {
  s: number
  i: number
  x: number
  y: number
  r: number
  label?: string
}

/** The words of one point: its text, where they are written and how they are anchored; `inside` a bubble that holds them. */
export interface Words {
  s: number
  i: number
  text: string
  x: number
  y: number
  anchor: 'start' | 'middle' | 'end'
  inside: boolean
}

/** The letter of a point's words (styles/plot.css), the air between them and a point, and how much wider the system's font runs than geometry.ts counts. */
const SIZE = 11
const AIR = 4
const WIDER = 1.2
/** The most room the words of one point take: a longer label is cut. */
const LONGEST = 150

/** The box the letters of a line of words take: 8 px over its baseline, 3 under it. */
const box = (x: number, y: number, w: number, anchor: Words['anchor']): Box => {
  const x0 = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2
  return { x0, x1: x0 + w, y0: y - 8, y1: y + 3 }
}

const touches = (a: Box, b: Box) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0

/**
 * Where each labelled point's words go inside `plot`, the biggest points first (they are the ones a person looks for
 * by name). The first of these places that touches nothing: inside the bubble, to the right, to the left, over, under.
 */
export function placeWords(spots: readonly Spot[], plot: Box): Words[] {
  const taken: Box[] = []
  const dots: (Box & { k: number })[] = spots.map((d, k) => ({ k, x0: d.x - d.r - 1, x1: d.x + d.r + 1, y0: d.y - d.r - 1, y1: d.y + d.r + 1 }))
  const order = spots.map((_, k) => k).sort((a, b) => spots[b]!.r - spots[a]!.r || a - b)
  const out: Words[] = []
  for (const k of order) {
    const d = spots[k]!
    if (!d.label?.trim()) continue
    const free = (b: Box) => b.x0 >= plot.x0 && b.x1 <= plot.x1 && b.y0 >= plot.y0 && b.y1 <= plot.y1 && !taken.some((t) => touches(b, t)) && !dots.some((o) => o.k !== k && touches(b, o))
    const tries = (text: string): Words[] => {
      const w = textWidth(text, SIZE) * WIDER
      const side = (anchor: 'start' | 'end'): Words => ({ s: d.s, i: d.i, text, x: anchor === 'start' ? d.x + d.r + AIR : d.x - d.r - AIR, y: d.y + 4, anchor, inside: false })
      const mid = (y: number): Words => ({ s: d.s, i: d.i, text, x: d.x, y, anchor: 'middle', inside: false })
      // Inside: only a bubble whose chord at the height of the letters is wider than the words.
      const chord = 2 * Math.sqrt(Math.max(0, d.r * d.r - 6 * 6))
      const inside: Words[] = w <= chord * 0.9 ? [{ s: d.s, i: d.i, text, x: d.x, y: d.y + 4, anchor: 'middle', inside: true }] : []
      return [...inside, side('start'), side('end'), mid(d.y - d.r - AIR), mid(d.y + d.r + AIR + SIZE)]
    }
    const want = fit(d.label.trim(), SIZE, LONGEST)
    let at = tries(want).find((p) => free(box(p.x, p.y, textWidth(p.text, SIZE) * WIDER, p.anchor)))
    if (!at) {
      // No place for all of it: as much as fits beside the point, on the side with more room (three letters at least).
      const [right, left] = [plot.x1 - (d.x + d.r + AIR), d.x - d.r - AIR - plot.x0]
      for (const [room, anchor] of (right >= left ? [[right, 'start'], [left, 'end']] : [[left, 'end'], [right, 'start']]) as [number, 'start' | 'end'][]) {
        const text = fit(d.label.trim(), SIZE, room / WIDER)
        if (text.replace('…', '').length < 3) continue
        const p: Words = { s: d.s, i: d.i, text, x: anchor === 'start' ? d.x + d.r + AIR : d.x - d.r - AIR, y: d.y + 4, anchor, inside: false }
        if (free(box(p.x, p.y, textWidth(text, SIZE) * WIDER, anchor))) {
          at = p
          break
        }
      }
    }
    if (!at) continue
    if (!at.inside) taken.push(box(at.x, at.y, textWidth(at.text, SIZE) * WIDER, at.anchor))
    out.push(at)
  }
  // In the order the points were given.
  return out.sort((a, b) => a.s - b.s || a.i - b.i)
}
