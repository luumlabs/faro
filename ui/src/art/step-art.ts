import type { StepKind } from '../components/chat/step-kind.ts'
import { arc, draw, k, O, R, ring, seedOf, w, type Spec, type Stroke } from './marks-data.ts'

/*
 * The small drawing beside each step Faro takes in a conversation (chat/WorkLine.tsx): one per kind of doing
 * (components/chat/step-kind.ts), a few ink lines over a loose wash on the canvas of 24, with the hand of `Mark`
 * (marks-data.ts) and no filter: a long turn shows many at once. Silent: the step's own words say what it is.
 */

const ink = (d: string, o = 0.9) => k(d, 1.25, o)
const soft = (d: string, o = 0.62) => k(d, 1, o)

const ART: Record<StepKind, readonly Spec[]> = {
  // A small flame of light: what it does when no drawing says it better.
  think: [w('light', O(12, 12.4, 6.4), 0.62), ink(ring(12, 12.4, 5.2)), soft('M12 5.2L12 3.4M18.6 12.4L20.4 12.4M12 19.6L12 21.2M5.4 12.4L3.6 12.4')],
  web: [w('sea', O(12, 12, 7.4), 0.6), ink(ring(12, 12, 7.2)), soft(arc(12, 12, 3.1, -90, 90, 7.2)), soft(arc(12, 12, 3.1, 90, 270, 7.2)), soft('M5.2 12L18.8 12')],
  // A page of the web being read: its sheet with the corner turned and its lines.
  page: [w('sand', 'M6 3.6L14.6 3.6L18.4 7.4L18.4 20.4L6 20.4Z', 0.62), ink('M6.2 3.8L14.4 3.8L18.2 7.6L18.2 20.2L6.2 20.2Z'), soft('M14.4 3.9L14.4 7.6L18.1 7.6'), soft('M8.8 11.2L15.6 11.2M8.8 14L15.6 14M8.8 16.8L13.2 16.8')],
  // Its hand on a page: the pointer, and the small lines of the touch.
  tap: [w('light', O(9.8, 9.8, 4.4), 0.6), ink('M9.4 8.8L9.4 19.2L12 16.6L14.2 20.8L16.2 19.8L14 15.8L17.8 15.6Z'), soft('M6.4 6.4L5 5M9.6 4.8L9.6 3M12.8 6.4L14.2 5M4.8 9.6L3 9.6')],
  search: [w('light', O(10.6, 10.6, 5.6), 0.66), ink(ring(10.6, 10.6, 5.4)), k('M14.7 14.8L19.6 19.8', 1.7, 0.9)],
  read: [w('sand', 'M3.6 7L12 8.4L20.4 7L20.4 17.6L12 19L3.6 17.6Z', 0.66), ink('M12 8.6Q8.4 6.2 3.8 7L3.8 17.4Q8.4 16.6 12 18.8'), ink('M12 8.6Q15.6 6.2 20.2 7L20.2 17.4Q15.6 16.6 12 18.8'), soft('M12 8.8L12 18.6')],
  write: [w('sand', 'M4 16.4L15.4 4.6L19.4 8.6L8 20Z', 0.6), ink('M15.6 4.8L19.2 8.4L8.4 19.2L4.4 19.8L5 15.6Z'), soft('M13.6 6.8L17.2 10.4')],
  mail: [w('rose', R(3.6, 6.6, 16.8, 11.4, 1.6), 0.6), ink(R(3.6, 6.6, 16.8, 11.4, 1.6)), ink('M4.2 7.6L12 13.2L19.8 7.6')],
  mac: [w('sea', R(3.4, 5.4, 17.2, 11.2, 1.6), 0.56), ink(R(3.4, 5.4, 17.2, 11.2, 1.6)), soft('M3.6 8.6L20.4 8.6'), ink('M8.6 19.6L15.4 19.6'), soft('M12 16.8L12 19.4')],
  time: [w('light', O(12, 12.2, 7), 0.62), ink(ring(12, 12.2, 6.9)), ink('M12 8L12 12.4L15 14.2')],
  coin: [w('light', O(12, 12, 7), 0.7), ink(ring(12, 12, 6.9)), soft(ring(12, 12, 4.2), 0.5), ink('M12 9.2L12 14.8')],
  memory: [w('rose', 'M7 3.8L17 3.8L17 20.2L12 16.6L7 20.2Z', 0.6), ink('M7.2 4L16.8 4L16.8 20L12 16.6L7.2 20Z'), soft('M9.6 8L14.4 8M9.6 11L14.4 11')],
  show: [w('light', R(3.8, 5, 16.4, 12, 1.4), 0.6), ink(R(3.8, 5, 16.4, 12, 1.4)), ink('M6.4 14.4L9.8 10.4L12.6 13L15 10.8L17.6 14.4'), soft('M9.4 20.4L12 17.2L14.6 20.4')],
  ask: [w('sand', 'M4 6L20 6L20 16L11 16L7 19.6L7 16L4 16Z', 0.62), ink('M5.4 5.8L18.6 5.8Q20 5.8 20 7.2L20 14.6Q20 16 18.6 16L11.2 16L7.2 19.6L7.2 16L5.4 16Q4 16 4 14.6L4 7.2Q4 5.8 5.4 5.8Z'), soft('M8.2 11L8.4 11M12 11L12.2 11M15.8 11L16 11', 0.9)],
  plug: [w('sea', R(6.4, 9, 11.2, 6.4, 2), 0.6), ink('M9 4L9 9M15 4L15 9'), ink('M6.6 9L17.4 9L17.4 12Q17.4 16 12 16Q6.6 16 6.6 12Z'), soft('M12 16L12 20.4')],
}

const drawn = new Map<StepKind, Stroke[]>()

/** A step's drawing through the hand: drawn once per kind and kept. */
export function stepStrokes(kind: StepKind): Stroke[] {
  let strokes = drawn.get(kind)
  if (!strokes) {
    strokes = draw(ART[kind], seedOf(`step:${kind}`))
    drawn.set(kind, strokes)
  }
  return strokes
}
