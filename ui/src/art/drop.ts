import { draw, O, seedOf, shake, w } from './marks-data.ts'

/*
 * The drop of paint that stands for a series wherever the series is named: the legend of a chart and the rows of its
 * ficha (chat/plot/Legend.tsx, explore/Ficha.tsx). One shape, shaken once, so a series is the same drop everywhere; and,
 * for a colour that comes round again past the sixth, the pen hatch across it (the bars' hatch, in three strokes at 45°).
 * Pure paths: the colour is the class of whatever draws them.
 */

/** The drop: a small wash, shaken once by the hand (art/marks-data.ts). */
export const DROP = draw([w('ink', O(12, 12, 6.2, 5.4), 1)], 9)[0]!.d

/** Its pen hatch, for a colour that comes round again: three strokes across the drop (a clip path cuts them to it). */
export const PEN = shake('M5 17L13 8M8.5 20L18.5 8.5M13 20L19 13', seedOf('chart:drop-hatch'), { amount: 0.3, wave: 5, step: 1, digits: 1 })
