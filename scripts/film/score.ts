// La música y el sonido del corto de Faro, originales y sintetizados aquí mismo (Web Audio sin tiempo real; ni una
// muestra ni un sonido ajeno): el mar debajo de todo (ruido filtrado que sube y baja como las olas), un piano de
// fieltro, cuerdas, campanas pequeñas y el aire del haz al barrer.
//
// Sigue la historia. La noche, en si menor: notas sueltas que no terminan de decir nada. Al encenderse el faro entra
// el motivo, en re mayor (re – fa♯ – la · si – la – fa♯ · mi), que se queda en el aire; el amanecer lo sube con
// arpegios y cuerdas hasta el primer re; la app lleva un acorde por pantalla y el soplo del haz en cada barrido (la
// noche que pasa en el encargo toma prestado el si menor del principio y vuelve a re al amanecer); y en el cierre el
// motivo vuelve entero y, por fin, baja a casa: … mi – re.
import { hash, rng } from './engine/core.ts'
import { integratedLoudness, master, truePeak } from './compositor/loudness.ts'
import { APP0, BEATS, beatAt, beatStart, CLOSE0, DAWN0, DAWN1, LAMP_ON, LAND0, SWEEP, sweepAt, type BeatId } from './timing.ts'

export interface Score { channels: Float32Array[]; sampleRate: number; lufs: number; peak: number; levels?: Record<string, number[]> }

const RATE = 48000
const hz = (midi: number): number => 440 * Math.pow(2, (midi - 69) / 12)
export const BUSES = ['mar', 'piano', 'cuerdas', 'campanas', 'grave', 'aire'] as const
type Bus = (typeof BUSES)[number]

function noise(ctx: BaseAudioContext, seconds: number, seed: number, brown = false): AudioBuffer {
  const buf = ctx.createBuffer(2, Math.round(seconds * RATE), RATE)
  for (let ch = 0; ch < 2; ch++) {
    const r = rng(seed + ch * 101)
    const d = buf.getChannelData(ch)
    let last = 0
    for (let i = 0; i < d.length; i++) {
      const w = r() * 2 - 1
      // ruido marrón (más grave, como agua lejos) o blanco
      last = brown ? (last + 0.02 * w) / 1.02 : w
      d[i] = brown ? last * 3.5 : w
    }
  }
  return buf
}

function hall(ctx: BaseAudioContext, seconds: number, seed: number): AudioBuffer {
  const buf = ctx.createBuffer(2, Math.round(seconds * RATE), RATE)
  for (let ch = 0; ch < 2; ch++) {
    const r = rng(seed + ch * 7)
    const d = buf.getChannelData(ch)
    for (let i = 0; i < d.length; i++) {
      const t = i / d.length
      d[i] = (r() * 2 - 1) * Math.pow(1 - t, 3.1) * (t < 0.006 ? t / 0.006 : 1)
    }
  }
  return buf
}

/** `solo`: solo esa familia de sonidos (para medir el equilibrio). */
async function mix(duration: number, solo?: Bus): Promise<Float32Array[]> {
  const ctx = new OfflineAudioContext(2, Math.round((duration + 0.5) * RATE), RATE)
  const out = ctx.createGain()
  out.gain.value = 0.9
  const glue = ctx.createDynamicsCompressor()
  glue.threshold.value = -20
  glue.ratio.value = 2.2
  glue.attack.value = 0.03
  glue.release.value = 0.4
  out.connect(glue).connect(ctx.destination)
  const wet = ctx.createGain()
  wet.gain.value = 0.42
  const verb = ctx.createConvolver()
  verb.buffer = hall(ctx, 4.2, 11)
  wet.connect(verb).connect(out)
  const bus = (name: Bus, level: number, send: number): GainNode => {
    const n = ctx.createGain()
    n.gain.value = solo && solo !== name ? 0 : level
    n.connect(out)
    const s = ctx.createGain()
    s.gain.value = send
    n.connect(s).connect(wet)
    return n
  }
  const SEA = bus('mar', 0.4, 0.12)
  const PIANO = bus('piano', 0.8, 0.9)
  const STR = bus('cuerdas', 0.2, 1.1)
  const BELL = bus('campanas', 0.26, 1.5)
  const LOW = bus('grave', 0.36, 0.25)
  const AIR = bus('aire', 0.6, 0.7)
  const pan = (to: AudioNode, p: number): StereoPannerNode => {
    const n = ctx.createStereoPanner()
    n.pan.value = p
    n.connect(to)
    return n
  }

  // ── Los instrumentos ───────────────────────────────────────────────────────────────────────────────────────────────
  /** Piano de fieltro: tres parciales que se apagan cada uno a su paso, tras un filtro que se cierra. */
  const felt = (t: number, midi: number, vel = 0.5, dur = 3.6, p = 0): void => {
    if (t < 0 || t > duration) return
    const f = hz(midi)
    const lp = ctx.createBiquadFilter()
    lp.type = 'lowpass'
    lp.frequency.setValueAtTime(700 + vel * 3000, t)
    lp.frequency.exponentialRampToValueAtTime(420, t + dur)
    lp.Q.value = 0.3
    lp.connect(pan(PIANO, p))
    const parts: [number, number, number][] = [[1, 1, 1], [2.002, 0.36, 0.62], [3.004, 0.13, 0.4], [4.012, 0.04, 0.26]]
    parts.forEach(([m, a, life], i) => {
      const o = ctx.createOscillator()
      o.type = i === 2 ? 'triangle' : 'sine'
      o.frequency.value = f * m
      o.detune.value = (hash(midi * 5 + i, 7) - 0.5) * 6
      const g = ctx.createGain()
      g.gain.setValueAtTime(0.0001, t)
      g.gain.exponentialRampToValueAtTime(vel * a, t + 0.007)
      g.gain.exponentialRampToValueAtTime(vel * a * 0.4, t + 0.22 * life + 0.05)
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur * life)
      o.connect(g).connect(lp)
      o.start(t)
      o.stop(t + dur * life + 0.05)
    })
  }
  /** Cuerdas: dos sierras algo desafinadas por nota, tras un filtro, con ataque lento. */
  const strings = (t: number, notes: number[], dur: number, vel = 0.5, attack = 1.6, bright = 900, release = 1.8): void => {
    for (const midi of notes) {
      const g = ctx.createGain()
      const v = vel / Math.sqrt(notes.length)
      g.gain.setValueAtTime(0.0001, t)
      g.gain.linearRampToValueAtTime(v, t + attack)
      g.gain.setValueAtTime(v, t + Math.max(attack, dur - release))
      g.gain.linearRampToValueAtTime(0.0001, t + dur)
      const lp = ctx.createBiquadFilter()
      lp.type = 'lowpass'
      lp.frequency.setValueAtTime(bright * 0.55, t)
      lp.frequency.linearRampToValueAtTime(bright, t + attack)
      lp.Q.value = 0.5
      lp.connect(g).connect(pan(STR, (hash(midi, 9) - 0.5) * 0.8))
      for (const cents of [-6, 7]) {
        const o = ctx.createOscillator()
        o.type = 'sawtooth'
        o.frequency.value = hz(midi)
        o.detune.value = cents
        o.connect(lp)
        o.start(t)
        o.stop(t + dur + 0.1)
      }
    }
  }
  /** Campana pequeña: un seno y dos parciales fuera de la serie, con cola. */
  const chime = (t: number, midi: number, vel = 0.4, dur = 2.8, p = 0): void => {
    const g = ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(vel, t + 0.004)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    g.connect(pan(BELL, p))
    ;[[1, 1], [2.41, 0.28], [4.13, 0.07]].forEach(([m, a]) => {
      const o = ctx.createOscillator()
      o.type = 'sine'
      o.frequency.value = hz(midi) * m
      const og = ctx.createGain()
      og.gain.value = a
      o.connect(og).connect(g)
      o.start(t)
      o.stop(t + dur + 0.05)
    })
  }
  /** Una nota grave y redonda (el bajo, pulsado con la yema). */
  const low = (t: number, midi: number, vel = 0.5, dur = 2.4): void => {
    const o = ctx.createOscillator()
    o.type = 'sine'
    o.frequency.value = hz(midi)
    const o2 = ctx.createOscillator()
    o2.type = 'triangle'
    o2.frequency.value = hz(midi) * 2
    const g2 = ctx.createGain()
    g2.gain.value = 0.12
    const g = ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(vel, t + 0.03)
    g.gain.exponentialRampToValueAtTime(vel * 0.5, t + 0.5)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    o.connect(g)
    o2.connect(g2).connect(g)
    g.connect(LOW)
    o.start(t)
    o2.start(t)
    o.stop(t + dur + 0.05)
    o2.stop(t + dur + 0.05)
  }
  const WHITE = noise(ctx, 8, 41)
  const BROWN = noise(ctx, 11, 77, true)
  /** Ruido filtrado con una curva de volumen. */
  const air = (to: AudioNode, src: AudioBuffer, t: number, dur: number, curve: [number, number][], f0: number, f1: number, q = 0.8, type: BiquadFilterType = 'bandpass', p0 = 0, p1 = 0): void => {
    if (t + dur < 0) return
    const s = ctx.createBufferSource()
    s.buffer = src
    s.loop = true
    const f = ctx.createBiquadFilter()
    f.type = type
    f.Q.value = q
    f.frequency.setValueAtTime(f0, Math.max(0, t))
    f.frequency.exponentialRampToValueAtTime(f1, t + dur)
    const g = ctx.createGain()
    g.gain.setValueAtTime(0.0001, Math.max(0, t))
    for (const [at, v] of curve) g.gain.linearRampToValueAtTime(Math.max(0.0001, v), Math.max(0, t + at * dur))
    const pn = ctx.createStereoPanner()
    pn.pan.setValueAtTime(p0, Math.max(0, t))
    pn.pan.linearRampToValueAtTime(p1, t + dur)
    s.connect(f).connect(g).connect(pn).connect(to)
    s.start(Math.max(0, t), hash(Math.round(t * 100), 5) * 4)
    s.stop(t + dur + 0.05)
  }

  // ── El mar, debajo de todo ─────────────────────────────────────────────────────────────────────────────────────────
  /** Cuánto mar se oye en cada momento: lleno de noche, lejos mientras se ve la app, y de vuelta al final. */
  const tide = (t: number): number => {
    const k: [number, number][] = [[0, 0], [2.5, 1], [LAMP_ON, 1], [LAMP_ON + 2.5, 0.66], [DAWN0, 0.6], [DAWN1, 0.5], [APP0, 0.26], [CLOSE0, 0.24], [CLOSE0 + 3, 0.6], [duration - 1, 0.55], [duration, 0]]
    let i = 0
    while (i < k.length - 2 && t > k[i + 1][0]) i++
    const u = Math.min(1, Math.max(0, (t - k[i][0]) / (k[i + 1][0] - k[i][0])))
    return k[i][1] + (k[i + 1][1] - k[i][1]) * u
  }
  let wave = -2.5
  for (let n = 0; wave < duration; n++) {
    const len = 6.6 + hash(n, 3) * 2.4
    const lvl = tide(wave + len * 0.4)
    const side = n % 2 ? 0.45 : -0.45
    // el cuerpo de la ola: grave, sube despacio y se retira más despacio aún
    air(SEA, BROWN, wave, len + 1.5, [[0.38, 0.9 * lvl], [0.5, 0.75 * lvl], [1, 0.06 * lvl]], 360, 680, 0.4, 'lowpass', side * 0.5, -side * 0.3)
    // la espuma: llega cuando rompe, y se va siseando hacia un lado
    air(SEA, WHITE, wave + len * 0.3, len * 0.75, [[0.22, 0.3 * lvl], [0.5, 0.16 * lvl], [1, 0.0001]], 2400, 900, 0.5, 'bandpass', side, -side)
    wave += len * 0.86
  }
  // un fondo de agua quieto, para que entre ola y ola no haya silencio
  air(SEA, BROWN, 0, duration, [[0.03, 0.24], [0.16, 0.24], [0.5, 0.12], [0.86, 0.09], [0.93, 0.18], [1, 0.0001]], 300, 300, 0.3, 'lowpass')

  // ── La noche (0 – LAMP_ON): si menor, sin resolver ─────────────────────────────────────────────────────────────────
  strings(1.2, [35, 47, 54], LAMP_ON + 0.6, 0.42, 4, 520, 3)
  ;[[0.27, 66, 0.3, 0.2], [0.47, 62, 0.26, -0.2], [0.66, 64, 0.28, 0.1], [0.83, 61, 0.24, -0.1]].forEach(([f, m, v, p]) => felt(f * LAMP_ON, m, v, 5, p))
  low(1.4, 35, 0.4, 6)
  low(LAMP_ON * 0.62, 35, 0.34, 5)

  // ── Se enciende (LAMP_ON) y entra el motivo, en re mayor ───────────────────────────────────────────────────────────
  const L = LAMP_ON
  chime(L, 81, 0.5, 5)
  chime(L + 0.08, 86, 0.3, 5, 0.3)
  low(L, 38, 0.6, 5)
  strings(L - 0.3, [38, 50, 57, 62, 66], 4.4, 0.5, 2.2, 1000)
  strings(L + 3.6, [43, 50, 59, 62, 67], 3.6, 0.5, 1.2, 1050)
  strings(L + 6.7, [45, 52, 57, 61, 64], DAWN0 - (L + 6.7) + 0.9, 0.5, 1.2, 1100)
  const motif: [number, number][] = [[0.9, 74], [1.8, 78], [2.7, 81], [3.9, 83], [4.8, 81], [5.7, 78], [6.9, 76]]
  motif.forEach(([dt, m], i) => felt(L + dt, m, 0.44 + (i === 3 ? 0.06 : 0), i === motif.length - 1 ? 6 : 4.2, i % 2 ? 0.14 : -0.14))
  low(L + 3.6, 43, 0.46, 4)
  low(L + 6.7, 45, 0.46, 4)
  // cada cosa que el haz pone en orden deja una campanita
  const order = [17.4, 20.8, 24, 31.3, 33.5, 38, 44, 52]
  const pent = [86, 90, 93, 88, 95, 91, 98, 93]
  order.forEach((phi, i) => chime(sweepAt(phi) + 0.75, pent[i], 0.16 + (i % 3) * 0.03, 2.2, i % 2 ? 0.5 : -0.5))
  // el aire del haz al pasar por delante
  air(AIR, WHITE, sweepAt(8), 5.2, [[0.4, 0.2], [0.75, 0.16], [1, 0.0001]], 500, 1500, 0.9, 'bandpass', 0.5, -0.4)

  // ── El amanecer (DAWN0 – DAWN1): arpegios que suben, cuerdas que crecen, y el primer re ────────────────────────────
  const bar = (DAWN1 - DAWN0) / 4
  const dawn: { pad: number[]; arp: number[] }[] = [
    { pad: [35, 47, 54, 59, 62], arp: [59, 62, 66, 71, 74, 71, 66, 62] },
    { pad: [31, 43, 55, 59, 62], arp: [55, 59, 62, 67, 71, 67, 62, 59] },
    { pad: [42, 50, 57, 62, 69], arp: [57, 62, 66, 69, 74, 69, 66, 62] },
    { pad: [33, 45, 57, 61, 64, 69], arp: [57, 61, 64, 69, 73, 76, 73, 69] },
  ]
  dawn.forEach((c, n) => {
    const t = DAWN0 + n * bar
    strings(t, c.pad, bar + 1.1, 0.5 + n * 0.09, 1.1, 1000 + n * 380)
    low(t, c.pad[0], 0.48 + n * 0.04, 3.4)
    c.arp.forEach((m, i) => felt(t + 0.2 + i * (bar / 8), m + (n >= 2 && i > 3 ? 12 : 0), 0.24 + n * 0.045 + (i === 0 ? 0.08 : 0), 2.6, (i / 7 - 0.5) * 0.9))
  })
  // el motivo otra vez, ahora con el día detrás
  ;[[2 * bar, 74], [2 * bar + 0.8, 78], [2 * bar + 1.6, 81], [2 * bar + 2.4, 83], [3 * bar, 81], [3 * bar + 0.9, 78], [3 * bar + 1.8, 76]].forEach(([dt, m], i) => felt(DAWN0 + dt, m + 12, 0.34 + i * 0.012, 3.6, i % 2 ? 0.2 : -0.2))
  air(AIR, WHITE, DAWN1 - 3.2, 3.3, [[0.8, 0.22], [1, 0.0001]], 700, 4200, 0.8, 'highpass')
  // …y llega a casa
  const HOME = DAWN1
  strings(HOME - 0.1, [38, 50, 57, 62, 66, 69], APP0 - HOME + 1.4, 0.74, 0.5, 1900, 2.6)
  low(HOME, 38, 0.74, 6)
  felt(HOME, 86, 0.5, 6)
  felt(HOME, 74, 0.46, 6)
  chime(HOME + 0.02, 93, 0.36, 5.5)
  ;[62, 66, 69, 74, 78].forEach((m, i) => felt(HOME + 0.9 + i * 0.3, m, 0.26, 4, (i - 2) * 0.2))
  // el faro baja a su sitio en la app
  ;[81, 78, 74, 69].forEach((m, i) => felt(LAND0 + 0.3 + i * 0.42, m, 0.28, 3.4, (i - 1.5) * 0.25))

  // ── La app: un acorde por pantalla, y el soplo del haz en cada barrido ─────────────────────────────────────────────
  // (con el tipo de los momentos: uno sin acorde no compila)
  const chords: Record<BeatId, { pad: number[]; fig: number[]; bass: number }> = {
    dia: { pad: [50, 57, 62, 66], fig: [74, 78, 81, 78], bass: 38 },
    vivo: { pad: [47, 54, 59, 62], fig: [71, 74, 78, 83, 78], bass: 35 },
    articulos: { pad: [43, 55, 59, 62, 66], fig: [74, 78, 79, 83], bass: 43 },
    laminas: { pad: [45, 52, 57, 61, 64], fig: [73, 76, 81, 78], bass: 45 },
    mac: { pad: [40, 52, 55, 59, 62], fig: [71, 76, 79, 76], bass: 40 },
    prueba: { pad: [42, 54, 57, 62, 66], fig: [74, 78, 81], bass: 42 },
    grafica: { pad: [43, 55, 59, 62], fig: [67, 71, 74], bass: 43 },
    finanzas: { pad: [45, 57, 61, 64], fig: [69, 73, 76], bass: 45 },
    lampara: { pad: [50, 57, 62, 64, 69], fig: [74, 76, 81], bass: 38 },
    sugiere: { pad: [42, 54, 57, 61, 64], fig: [73, 76, 78, 81], bass: 42 },
    recuerda: { pad: [42, 54, 57, 62], fig: [74, 78, 81], bass: 42 },
    bolsillo: { pad: [43, 55, 59, 62], fig: [79, 83, 86], bass: 43 },
    archivos: { pad: [40, 55, 59, 62, 66], fig: [71, 74, 78, 79], bass: 40 },
    pagar: { pad: [43, 54, 59, 62, 66], fig: [74, 78, 79], bass: 43 },
    encargo: { pad: [38, 54, 57, 62, 64], fig: [74, 76, 78], bass: 38 },
    significado: { pad: [43, 55, 59, 62, 66], fig: [71, 74, 79, 78], bass: 43 },
    cofre: { pad: [45, 52, 57, 62, 64], fig: [69, 74, 76, 73], bass: 45 },
  }
  BEATS.forEach((b, i) => {
    const t = beatStart(i)
    const c = chords[b.id]
    // el encargo deja sitio a la noche que pasa (de 2,6 a 3,85 s): su acorde llega hasta ella
    const len = b.id === 'encargo' ? 2.7 : b.len
    strings(t + 0.1, c.pad, len + 0.9, 0.42, 0.7, 1250, 1.2)
    low(t + 0.12, c.bass, 0.42, 2.6)
    c.fig.forEach((m, k) => felt(t + 0.55 + k * 0.38, m, 0.3 + (k === 0 ? 0.05 : 0), 3, (k - 1) * 0.22))
    if (b.sweep) air(AIR, WHITE, t - 0.1, SWEEP + 0.5, [[0.35, 0.24], [0.7, 0.14], [1, 0.0001]], 520, 2100, 0.9, 'bandpass', -0.7, 0.6)
  })
  // un toque de madera muy pequeño donde se pulsa: el puntero de Faro, o su dedo
  const tap = (at: number, vel = 1): void => {
    air(AIR, WHITE, at, 0.07, [[0.1, 0.5 * vel], [1, 0.0001]], 1900, 900, 3, 'bandpass')
    chime(at + 0.02, 98, 0.1 * vel, 0.9)
  }
  tap(beatAt('vivo') + 2.46)
  tap(beatAt('articulos') + 1.86, 0.8)
  tap(beatAt('laminas') + 1.15, 0.7)
  tap(beatAt('laminas') + 2.76, 0.9)
  chime(beatAt('laminas') + 2.95, 90, 0.12, 2.0, 0.15)
  ;[1.3, 2.0, 2.6].forEach((dt) => tap(beatAt('mac') + dt, 0.55))
  tap(beatAt('lampara') + 1.25, 0.75)
  tap(beatAt('sugiere') + 2.45)
  tap(beatAt('archivos') + 2.7, 0.7)
  tap(beatAt('pagar') + 1.9)
  tap(beatAt('encargo') + 1.9)
  // Face ID: una campana pequeña, la misma las dos veces
  chime(beatAt('pagar') + 2.05, 93, 0.14, 2.4, 0.2)
  chime(beatAt('encargo') + 2.05, 93, 0.14, 2.4, 0.2)
  // la noche que pasa: el si menor de la noche del principio, un momento, y de vuelta a re cuando vuelve el día
  const N = beatAt('encargo')
  strings(N + 2.5, [35, 47, 54, 59, 62], 1.6, 0.4, 0.5, 620, 0.6)
  low(N + 2.55, 35, 0.4, 2)
  felt(N + 2.75, 66, 0.22, 3, -0.2)
  felt(N + 3.2, 62, 0.2, 3, 0.2)
  strings(N + 3.75, [38, 50, 57, 62, 66], 2.4, 0.44, 0.45, 1300, 1)
  low(N + 3.8, 38, 0.44, 2.4)
  chime(N + 3.85, 86, 0.16, 3, -0.3)
  ;[78, 81, 86].forEach((m, k) => felt(N + 4.2 + k * 0.32, m, 0.24, 3, (k - 1) * 0.25))

  // ── El cierre: el motivo entero, que por fin baja a casa ───────────────────────────────────────────────────────────
  const C = CLOSE0
  air(AIR, WHITE, C - 0.1, SWEEP + 0.7, [[0.35, 0.26], [0.7, 0.14], [1, 0.0001]], 480, 1800, 0.9, 'bandpass', -0.7, 0.6)
  strings(C + 0.1, [43, 55, 59, 62, 66], 3.4, 0.5, 1, 1300)
  strings(C + 3.2, [45, 57, 61, 64, 69], 2.6, 0.54, 0.8, 1500)
  low(C + 0.12, 43, 0.46, 3.2)
  low(C + 3.2, 45, 0.48, 3)
  const last: [number, number][] = [[1.3, 74], [1.95, 78], [2.6, 81], [3.4, 83], [4.05, 81], [4.7, 78], [5.35, 76]]
  last.forEach(([dt, m], i) => felt(C + dt, m, 0.42 + i * 0.01, 4, i % 2 ? 0.14 : -0.14))
  const END = C + 6.1
  felt(END, 74, 0.52, 7)
  felt(END, 62, 0.44, 7)
  felt(END + 0.02, 50, 0.4, 7)
  low(END, 38, 0.7, 6)
  chime(END + 0.03, 86, 0.34, 6)
  chime(END + 0.9, 93, 0.16, 5, 0.3)
  strings(END - 0.15, [38, 50, 57, 62, 66, 69], duration - END + 0.3, 0.7, 0.6, 1700, 2.4)
  ;[66, 69, 74].forEach((m, i) => felt(END + 0.7 + i * 0.34, m, 0.22, 5, (i - 1) * 0.3))

  const rendered = await ctx.startRendering()
  const n = Math.round(duration * RATE)
  return [rendered.getChannelData(0).slice(0, n), rendered.getChannelData(1).slice(0, n)]
}

const rmsDb = (ch: Float32Array[], a: number, b: number): number => {
  let sum = 0
  const i0 = Math.round(a * RATE)
  const i1 = Math.min(ch[0].length, Math.round(b * RATE))
  for (let i = i0; i < i1; i++) sum += ch[0][i] * ch[0][i] + ch[1][i] * ch[1][i]
  return +(10 * Math.log10(sum / (2 * Math.max(1, i1 - i0)) + 1e-12)).toFixed(1)
}

export async function renderScore(duration: number, report = false): Promise<Score> {
  const channels = await mix(duration)
  // fundido final
  const n = channels[0].length
  const fade = Math.round(1.4 * RATE)
  for (const c of channels) for (let i = 0; i < fade; i++) c[n - 1 - i] *= i / fade
  let levels: Record<string, number[]> | undefined
  if (report) {
    // el equilibrio, en números (dB RMS antes de masterizar): cada familia a solas, por tramos de la historia
    const cuts: [number, number][] = [[0, LAMP_ON], [LAMP_ON, DAWN0], [DAWN0, DAWN1], [DAWN1, APP0], [APP0, CLOSE0], [CLOSE0, duration]]
    levels = { todo: cuts.map(([a, b]) => rmsDb(channels, a, b)) }
    for (const b of BUSES) {
      const solo = await mix(duration, b)
      levels[b] = cuts.map(([a, z]) => rmsDb(solo, a, z))
    }
  }
  master(channels, RATE, -16, -1.5)
  return { channels, sampleRate: RATE, lufs: +integratedLoudness(channels, RATE).toFixed(2), peak: +truePeak(channels).toFixed(2), levels }
}
