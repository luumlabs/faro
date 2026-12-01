/*
 * The six tones of a chart's series, as the class their marks carry (styles/plot.css): s0 is ink; s1 to s4, the
 * washes of sea, light, rose and sand; s5, the faint ink. A seventh series comes round to the first tone again, under
 * the pen hatch: its tone number is the first's plus 6, which the class ignores. Which series gets which tone is
 * decided by components/chat/visual/tones.ts (a shape and a line do not take them in the same order); this file is
 * only the class a tone is written as.
 */

import { TONES } from '../../components/chat/visual/tones.ts'

export { TONES }

/** The class of series `i`'s tone. */
export const tone = (i: number) => `s${((i % TONES) + TONES) % TONES}`
