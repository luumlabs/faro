// Los tiempos del corto (en segundos), compartidos por la imagen y la música. El guion está en film.ts.

/** Se enciende la linterna del faro. */
export const LAMP_ON = 9.8
/** Velocidad del haz: grados por segundo (una vuelta cada 25,7 s: entre el giro lento y el de trabajo de la app). */
export const OMEGA = 14
/** El haz nace apuntando arriba a la izquierda (40° sobre el horizonte) y baja barriendo el mar. */
export const BEAM_START = -40
/** Segundos desde LAMP_ON hasta que el haz pasa por una inclinación `phi` (grados bajo el horizonte, hacia la izquierda). */
export const sweepAt = (phi: number): number => LAMP_ON + 0.5 + (phi - BEAM_START) / OMEGA
/** La cuña opuesta llega arriba del todo y empieza a traer el día. */
export const DAWN0 = sweepAt(90)
/** …y media vuelta después lo ha traído entero. */
export const DAWN1 = DAWN0 + 180 / OMEGA
/** El faro, ya de tinta sobre papel, baja a su sitio en la app. */
export const LAND0 = DAWN1 + 1.6
export const APP0 = LAND0 + 3.4

/**
 * Los momentos de la app: cuánto dura cada uno, qué rótulo lleva (text.ts) y si lo trae un barrido del haz
 * (`sweep: false`: sigue en la misma pantalla que el anterior).
 */
export const BEATS = [
  { id: 'dia', cap: 'dia', len: 3.1, sweep: true },
  { id: 'vivo', cap: 'vivo', len: 4.1, sweep: true },
  { id: 'articulos', cap: 'articulos', len: 4.4, sweep: true },
  { id: 'laminas', cap: 'laminas', len: 4.6, sweep: true },
  { id: 'mac', cap: 'mac', len: 4.4, sweep: true },
  { id: 'prueba', cap: 'prueba', len: 3.6, sweep: true },
  { id: 'grafica', cap: 'cuentas', len: 2.5, sweep: true },
  { id: 'finanzas', cap: 'cuentas', len: 2.6, sweep: true },
  { id: 'lampara', cap: 'lampara', len: 3.2, sweep: true },
  { id: 'sugiere', cap: 'sugiere', len: 3.8, sweep: true },
  { id: 'recuerda', cap: 'recuerda', len: 3.0, sweep: true },
  { id: 'bolsillo', cap: 'bolsillo', len: 2.9, sweep: false },
  { id: 'archivos', cap: 'archivos', len: 3.4, sweep: true },
  { id: 'pagar', cap: 'pagar', len: 3.5, sweep: true },
  { id: 'encargo', cap: 'encargo', len: 6.0, sweep: true },
  { id: 'significado', cap: 'significado', len: 3.6, sweep: true },
  { id: 'cofre', cap: 'cofre', len: 3.4, sweep: true },
] as const
export type BeatId = (typeof BEATS)[number]['id']
export type CapId = (typeof BEATS)[number]['cap']
/** Lo que tarda el haz en cruzar el cuadro y traer la pantalla siguiente. */
export const SWEEP = 1.0
export const beatStart = (i: number): number => APP0 + BEATS.slice(0, i).reduce((s, b) => s + b.len, 0)
/** Acaba la app y empieza el cierre. */
export const CLOSE0 = beatStart(BEATS.length)
/** El cierre: el papel limpio, el faro que sube, su nombre y dónde vive (8,8 s). */
export const CLOSE_LEN = 8.8
export const DURATION = CLOSE0 + CLOSE_LEN
/** Dónde empieza el momento `id` (para la música y los cortes). */
export const beatAt = (id: BeatId): number => beatStart(BEATS.findIndex((b) => b.id === id))
