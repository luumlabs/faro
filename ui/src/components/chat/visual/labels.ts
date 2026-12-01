/*
 * Each line's name written where the line ends (diseno-visuales.md §1.2): so the colour is never the only way to tell
 * them apart. Only with 2 to 5 lines and at least 560 px of width; 11 px in soft ink with a paper edge, just before
 * the line's last point and at least 13 px from the next name, never outside the plot. Never on its own line, whose
 * paper edge would cut it: above the line where it comes up to its end, under it where it comes down. Pure.
 */

/**
 * Names at the end of the lines only for this many lines, and from this width. `lift`: the baseline over the line
 * (the letters' tails clear it); `drop`: the baseline under it (the capitals clear it).
 */
export const NAMED = { min: 2, max: 5, width: 560, gap: 13, lift: 7, drop: 12 } as const

export const namesAtEnd = (lines: number, W: number) => lines >= NAMED.min && lines <= NAMED.max && W >= NAMED.width

export interface End {
  /** Where the line ends, in plot pixels. */
  x: number
  y: number
  name: string
  tone: number
  /** How high and how low its own line runs under where its name is written (`runUnder`). */
  under?: { top: number; bottom: number }
  /** The same for each of the other lines there: a name is never written over any of them either. */
  others?: { top: number; bottom: number }[]
}

/**
 * How high (`top`) and how low (`bottom`) a line runs between `x0` and `x1`, in plot pixels: its points there and
 * where it crosses each edge. `pts` left to right, one run without gaps.
 */
export function runUnder(pts: readonly (readonly [number, number])[], x0: number, x1: number): { top: number; bottom: number } | undefined {
  const ys: number[] = []
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i]!
    if (x >= x0 && x <= x1) ys.push(y)
    const next = pts[i + 1]
    if (!next || next[0] === x) continue
    for (const edge of [x0, x1]) if ((x - edge) * (next[0] - edge) < 0) ys.push(y + ((next[1] - y) * (edge - x)) / (next[0] - x))
  }
  return ys.length ? { top: Math.min(...ys), bottom: Math.max(...ys) } : undefined
}

/** The letters of a name around its baseline (11 px: 8 over it, 3 under it). */
const LETTERS = { up: 8, down: 3 }

/**
 * Where a name would go on its own: over its line, or under it when that is nearer (and fits), so it never sits on it;
 * and of the two, one where no other line runs, if there is one (in a stack, the lower name goes inside its own wash).
 */
function wanted(e: End, top: number, bottom: number): number {
  const over = (e.under?.top ?? e.y) - NAMED.lift
  if (!e.under) return over
  const below = e.under.bottom + NAMED.drop
  const first = over >= top && (below > bottom || e.y - over <= below - e.y) ? over : below <= bottom ? below : over
  const clear = (at: number) => !(e.others ?? []).some((o) => at - LETTERS.up < o.bottom + 2 && at + LETTERS.down > o.top - 2)
  if (clear(first)) return first
  const second = first === over ? below : over
  return second >= top && second <= bottom && clear(second) ? second : first
}

/**
 * Where each name goes: its baseline a little over its line's end (or under it, `wanted`), moved the least it takes
 * for every two to be `gap` apart, and kept between `top` and `bottom`. In the order the lines were given.
 */
export function endLabels(ends: readonly End[], o: { top: number; bottom: number; gap?: number }): (End & { at: number })[] {
  const gap = o.gap ?? NAMED.gap
  const placed = ends.map((e, k) => ({ k, want: Math.min(o.bottom, Math.max(o.top, wanted(e, o.top, o.bottom))) })).sort((a, b) => a.want - b.want || a.k - b.k)
  // Down from the top, each at least `gap` under the one above…
  const at = placed.map((x) => x.want)
  for (let i = 1; i < at.length; i++) at[i] = Math.max(at[i]!, at[i - 1]! + gap)
  // …and, if the last went past the bottom, all of them up again as far as it takes.
  const over = (at.at(-1) ?? o.bottom) - o.bottom
  if (over > 0) for (let i = at.length - 1; i >= 0; i--) at[i] = i === at.length - 1 ? at[i]! - over : Math.min(at[i]!, at[i + 1]! - gap)
  const out = new Array<End & { at: number }>(ends.length)
  placed.forEach((x, i) => (out[x.k] = { ...ends[x.k]!, at: Math.max(o.top, at[i]!) }))
  return out
}

// ── The words of a target line ──────────────────────────────────────────────────────────────────────────────────────

/** A box of plot pixels that words must not cover (a bar, a value written over one). */
export interface Box {
  x0: number
  x1: number
  y0: number
  y1: number
}

/**
 * Where the words of a target go («Meta 2000 €», 11 px, `width` wide): over its line at the right end, as always; where
 * a bar or a value stands there, at the left end; then under the line, at the right and at the left. The first place
 * that touches nothing in `taken`; none when nothing is free (the layout then gives them a line over the plot). `y` is
 * the line's; `left` and `right`, the plot's ends. `fixed`: the chart cannot take that line (zoomed, it keeps the whole
 * chart's height); then they also look all along their line, over it and under it, from the right, and at worst go
 * where they cover least.
 */
export function targetSpot(o: { y: number; width: number; left: number; right: number; size: number; top: number; bottom: number; fixed?: boolean }, taken: readonly Box[]): { x: number; y: number; anchor: 'start' | 'end' } | undefined {
  const over = o.y - 5
  const under = o.y + o.size + 3
  const ends = [
    { x: o.right, y: over, anchor: 'end' as const },
    { x: o.left, y: over, anchor: 'start' as const },
    { x: o.right, y: under, anchor: 'end' as const },
    { x: o.left, y: under, anchor: 'start' as const },
  ]
  const fits = (p: (typeof ends)[number]) => p.y - LETTERS.up >= o.top && p.y + LETTERS.down <= o.bottom
  // How much of what stands there the words would cover (a little air around each thing counts).
  const covered = (p: (typeof ends)[number]) => {
    const box = { x0: p.anchor === 'end' ? p.x - o.width : p.x, x1: p.anchor === 'end' ? p.x : p.x + o.width, y0: p.y - LETTERS.up, y1: p.y + LETTERS.down }
    let sum = 0
    for (const b of taken) {
      const w = Math.min(box.x1, b.x1 + 2) - Math.max(box.x0, b.x0 - 2)
      const h = Math.min(box.y1, b.y1 + 1) - Math.max(box.y0, b.y0 - 1)
      if (w > 0 && h > 0) sum += w * h
    }
    return sum
  }
  const free = ends.find((p) => fits(p) && covered(p) === 0)
  if (free || !o.fixed) return free
  const along = [over, under].flatMap((y) => Array.from({ length: Math.max(0, Math.floor((o.right - o.left - o.width) / 4)) + 1 }, (_, k) => ({ x: o.right - 4 * k, y, anchor: 'end' as const })))
  const room = [...ends, ...along].filter(fits)
  if (!room.length) return ends[0]
  let best = room[0]!
  let least = covered(best)
  for (const p of room.slice(1)) {
    if (least === 0) break
    const c = covered(p)
    if (c < least) [best, least] = [p, c]
  }
  return best
}
