/*
 * A picture seen large: how it is magnified and moved under her fingers (ui/test/zoom.test.ts). Pure: chat/Media.tsx
 * only turns touches into these numbers and these numbers into a transform.
 *
 * A view is `translate(x, y) scale(scale)` around the centre of its box. Points are measured from that centre.
 */

export interface View {
  scale: number
  x: number
  y: number
}

export interface Size {
  w: number
  h: number
}

export const REST: View = { scale: 1, x: 0, y: 0 }
export const ZOOM_MAX = 4
/** Where a double tap takes a picture at rest. */
export const ZOOM_TAP = 2.5

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))

/** The picture never leaves its box: at rest it sits in the middle; magnified, it moves up to its own edges. */
export function bound(v: View, box: Size, picture: Size): View {
  const scale = clamp(v.scale, 1, ZOOM_MAX)
  /** How far it may be from the middle along one side: nothing while it fits in its box that way. */
  const within = (at: number, shown: number, room: number) => {
    const reach = (shown * scale - room) / 2
    return reach > 0 ? clamp(at, -reach, reach) : 0
  }
  return { scale, x: within(v.x, picture.w, box.w), y: within(v.y, picture.h, box.h) }
}

/** Magnified to `scale` with the point (px, py) staying where it is on the screen. */
export function zoomAt(v: View, scale: number, px: number, py: number): View {
  const next = clamp(scale, 1, ZOOM_MAX)
  const k = next / v.scale
  return { scale: next, x: px - (px - v.x) * k, y: py - (py - v.y) * k }
}

export interface Pinch {
  /** The view when the two fingers came down. */
  view: View
  distance: number
  cx: number
  cy: number
}

/** Two fingers that began as `start` and are now `distance` apart around (cx, cy): the picture follows both. */
export function pinched(start: Pinch, distance: number, cx: number, cy: number): View {
  const at = zoomAt(start.view, start.view.scale * (start.distance > 0 ? distance / start.distance : 1), start.cx, start.cy)
  return { scale: at.scale, x: at.x + (cx - start.cx), y: at.y + (cy - start.cy) }
}

/** Close enough to rest to be put back there when the fingers lift. */
export const atRest = (v: View) => v.scale < 1.05
