import { clockText } from '../../../fmt.ts'
import { t, type Key } from '../../../i18n/index.ts'
import type { RouteChart, Travel } from './types.ts'

/*
 * A journey's stops as chat/Route.tsx draws them (the server read them: server/src/tools/visual-schema.ts readRoute):
 * each stop with its time, its name and its place; between one and the next, the way of going and how long it takes,
 * with the words a screen reader says for it («En tren, 2 h 30 min, hasta Valencia.»). The first and the last are its
 * ends. Pure; every word comes out as text. Its words are in the `visual` catalog.
 */

export const TRAVELS: readonly Travel[] = ['walk', 'car', 'bus', 'train', 'plane', 'boat', 'bike']

const TRAVEL_WORDS: Record<Travel, Key> = {
  walk: 'visual.irAPie',
  car: 'visual.irEnCoche',
  bus: 'visual.irEnAutobus',
  train: 'visual.irEnTren',
  plane: 'visual.irEnAvion',
  boat: 'visual.irEnBarco',
  bike: 'visual.irEnBici',
}

/** The way of going in her words («En tren»). */
export const travelWords = (by: Travel) => t(TRAVEL_WORDS[by])

/** A journey of this many stops or fewer may run across the page, on a window wide enough (styles/piezas-nuevas.css). */
export const ACROSS_MAX = 5

/**
 * Whether a journey may run across a wide page: few stops, and none with more to say than its name and its place. A
 * stop's detail («Embarca a las 9:10») has room under the line going down, not in a narrow column under a dot.
 */
export const runsAcross = (stops: readonly Stop[]) => stops.length <= ACROSS_MAX && stops.every((s) => !s.detail)

export interface Leg {
  by?: Travel
  duration?: string
  /** What a screen reader says of it, in words. */
  said: string
}

export interface Stop {
  title: string
  time?: string
  place?: string
  detail?: string
  /** The first or the last: drawn a little stronger. */
  end: boolean
  /** The way on to the next stop: none after the last, and none when nothing is said of it. */
  leg?: Leg
}

const words = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)

export function routeStops(c: RouteChart): Stop[] {
  const raw = (Array.isArray(c.stops) ? c.stops : []).filter((s) => !!words(s?.title, 80)).slice(0, 12)
  return raw.map((s, i): Stop => {
    const stop: Stop = { title: words(s.title, 80)!, end: i === 0 || i === raw.length - 1 }
    // An hour, as her clock writes hours, whichever way the model wrote it («14:05», «2:05 p. m.»); other words as written.
    const time = words(s.time, 20)
    if (time) stop.time = clockText(time)
    const place = words(s.place, 80)
    if (place) stop.place = place
    const detail = words(s.detail, 160)
    if (detail) stop.detail = detail
    const next = raw[i + 1]
    if (!next) return stop
    const by = TRAVELS.includes(s.by as Travel) ? s.by : undefined
    const duration = words(s.duration, 24)
    if (!by && !duration) return stop
    const to = words(next.title, 80)!
    const said = by && duration ? t('visual.tramoComoCuanto', { by: travelWords(by), duration, to }) : by ? t('visual.tramoComo', { by: travelWords(by), to }) : t('visual.tramoCuanto', { duration: duration!, to })
    stop.leg = { said, ...(by ? { by } : {}), ...(duration ? { duration } : {}) }
    return stop
  })
}
