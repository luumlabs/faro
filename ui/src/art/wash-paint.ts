/*
 * A wash layer as a drawing of its own, for painting it once to an image (art/Wash.tsx). No DOM and no styles here,
 * so the string can be proved in ui/test/wash.test.ts.
 */

export type WashTone = 'sea' | 'light' | 'sand' | 'rose'

export interface Blot {
  cx: number
  cy: number
  rx: number
  ry: number
  tone: WashTone
  /** 0–1 */
  strength: number
  rotate?: number
}

export const TONES: WashTone[] = ['sea', 'light', 'sand', 'rose']
/** The layer's own box (its viewBox) and how much around it the painted image covers: the filter spills over. */
export const BOX = { w: 800, h: 240 }
export const SPILL = { x: 300, y: 140 }
/** Pixels per unit of the painted image: a wash has no sharp edge to lose. */
export const SCALE = 1.25
/** A card's wash (about 200 px across) is painted at half that: a quarter of the pixels, and nothing lost. */
export const CARD_SCALE = SCALE / 2
/**
 * A wash seen across the whole window (a chart seen large) is drawn two or three times larger than it is painted: its
 * grain, a speck of a unit or two, came out as a coarse sand. It is painted at more pixels and with a grain finer by as
 * much, so the paper's tooth stays the size it is in the conversation.
 */
export const LARGE_SCALE = SCALE * 1.6
export const LARGE_GRAIN = 2.2
/**
 * How much of a wash's pigment the paper's grain eats: as much as ever by day; a wash that gives light at night (`glow`)
 * is eaten less, since under `screen` every speck the grain leaves bare reads as sand on the light.
 */
export const BITE = { paper: [1.25, 1.32], glow: [0.7, 1.16] } as const

/** The grain's frequency, finer by `grain`, to two decimals: 0.62 as it has always been, 1.12 on a large wash. */
const grainOf = (grain: number) => Math.round(0.62 * grain * 100) / 100

export const filterOf = (id: string, seed: number, i: number, grain = 1, bite: readonly [number, number] = BITE.paper) =>
  `<filter id="${id}" x="-25%" y="-40%" width="150%" height="180%" color-interpolation-filters="sRGB">` +
  `<feTurbulence type="fractalNoise" baseFrequency="0.011 0.019" numOctaves="3" seed="${seed + i * 11}" result="warp"/>` +
  `<feDisplacementMap in="SourceGraphic" in2="warp" scale="58" xChannelSelector="R" yChannelSelector="G" result="shape"/>` +
  `<feGaussianBlur in="shape" stdDeviation="3.2" result="soft"/>` +
  `<feTurbulence type="fractalNoise" baseFrequency="${grainOf(grain)}" numOctaves="2" seed="${seed + i * 5 + 3}" result="grain"/>` +
  `<feColorMatrix in="grain" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -${bite[0]} ${bite[1]}" result="pigment"/>` +
  `<feComposite in="soft" in2="pigment" operator="in"/></filter>`

/** One layer as a drawing of its own (a string: what `paint` turns into an image), with the colours written in. */
export function layerSvg(blots: Blot[], seed: number, i: number, colors: Record<WashTone, string>, scale = SCALE, grain = 1, bite: readonly [number, number] = BITE.paper): string {
  const shapes = blots
    .map((b) => {
      const c = colors[b.tone]
      // The body of the blot and, over it, its edge: where the water dried there is more pigment.
      return (
        `<g transform="rotate(${b.rotate ?? 0} ${b.cx} ${b.cy})">` +
        `<ellipse cx="${b.cx}" cy="${b.cy}" rx="${b.rx}" ry="${b.ry}" fill="${c}" opacity="${b.strength}"/>` +
        `<ellipse cx="${b.cx}" cy="${b.cy}" rx="${b.rx * 0.97}" ry="${b.ry * 0.94}" fill="none" stroke="${c}" stroke-width="7" opacity="${b.strength * 0.55}"/></g>`
      )
    })
    .join('')
  const w = BOX.w + 2 * SPILL.x
  const h = BOX.h + 2 * SPILL.y
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w * scale}" height="${h * scale}" viewBox="${-SPILL.x} ${-SPILL.y} ${w} ${h}"><defs>${filterOf('w', seed, i, grain, bite)}</defs><g filter="url(#w)">${shapes}</g></svg>`
}
