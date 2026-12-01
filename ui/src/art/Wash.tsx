import { useContext, useEffect, useId, useState, useSyncExternalStore, type CSSProperties } from 'react'
import './art.css'
import { SkyMotionContext, ViewPlaceContext } from './sky-motion.ts'
import { PaintedCache, paintQueue } from './wash-cache.ts'
import { BITE, BOX, CARD_SCALE, LARGE_GRAIN, LARGE_SCALE, SCALE, SPILL, TONES, layerSvg, type Blot, type WashTone } from './wash-paint.ts'

/*
 * Una aguada: manchas de color con borde de agua y grano de pigmento, pintadas por el navegador.
 *
 * No es una imagen de archivo: son formas simples pasadas por un filtro (ruido que deforma el contorno, un
 * desenfoque corto y el grano del papel que se come parte del pigmento).
 *
 * Ese filtro es caro, y el navegador lo volvía a calcular cada vez que la aguada aparecía (en el iPhone, cada vez
 * que se cambiaba a la Bitácora o a Finanzas: se notaba como una carga). Así que cada capa se pinta UNA vez a una
 * imagen en memoria (`paint`) y lo que se enseña y se mueve es esa imagen, que no cuesta nada. Si pintarla falla,
 * queda el dibujo con su filtro, como antes.
 *
 * Cada imagen es grande (hasta 1750 × 650 px) y las tarjetas de artículos pueden pedir muchas: se guardan como mucho
 * 24 que no estén en pantalla (las que se ven nunca se sueltan) y la que lleva más tiempo sin verse se suelta y se
 * libera. Se pintan de una en una, cuando la página tiene un momento libre: la primera visita a una página llena de
 * aguadas no pinta ocho a la vez. `size="card"` pinta a media escala y con la semilla en 12 cuadros por escena: la
 * misma semilla da siempre la misma acuarela.
 */

const SCENES: Record<string, Blot[][]> = {
  /** El amanecer sobre el agua: dos estratos separados sin solapar en el centro. */
  dawn: [
    [
      { cx: 210, cy: 112, rx: 270, ry: 72, tone: 'sea', strength: 0.44, rotate: -3 },
      { cx: 700, cy: 132, rx: 220, ry: 58, tone: 'sand', strength: 0.28, rotate: 3 },
    ],
    [
      { cx: 615, cy: 68, rx: 175, ry: 54, tone: 'light', strength: 0.42, rotate: -6 },
      { cx: 140, cy: 62, rx: 145, ry: 42, tone: 'rose', strength: 0.24, rotate: 4 },
    ],
  ],
  /** Pleno día: cielo abierto y nubes altas muy ligeras. */
  noon: [
    [
      { cx: 250, cy: 120, rx: 280, ry: 66, tone: 'sea', strength: 0.36, rotate: -2 },
      { cx: 710, cy: 146, rx: 210, ry: 52, tone: 'sea', strength: 0.26, rotate: 3 },
    ],
    [
      { cx: 580, cy: 70, rx: 185, ry: 48, tone: 'sand', strength: 0.32, rotate: -4 },
      { cx: 220, cy: 64, rx: 125, ry: 34, tone: 'light', strength: 0.18, rotate: 4 },
    ],
  ],
  /** El atardecer: nubes largas y limpias en dos alturas. */
  dusk: [
    [
      { cx: 220, cy: 136, rx: 280, ry: 66, tone: 'sea', strength: 0.44, rotate: -3 },
      { cx: 680, cy: 126, rx: 225, ry: 58, tone: 'rose', strength: 0.34, rotate: 3 },
    ],
    [
      { cx: 590, cy: 72, rx: 185, ry: 46, tone: 'light', strength: 0.38, rotate: -5 },
      { cx: 170, cy: 68, rx: 150, ry: 38, tone: 'sea', strength: 0.24, rotate: 4 },
    ],
  ],
  /** La noche: nubes oscuras costeras separadas y una bruma cálida hacia el faro. */
  night: [
    [
      { cx: 230, cy: 124, rx: 295, ry: 74, tone: 'sea', strength: 0.5, rotate: -3 },
      { cx: 710, cy: 144, rx: 225, ry: 60, tone: 'sea', strength: 0.38, rotate: 3 },
    ],
    [
      { cx: 560, cy: 68, rx: 195, ry: 46, tone: 'sand', strength: 0.28, rotate: 2 },
      { cx: 675, cy: 76, rx: 105, ry: 34, tone: 'light', strength: 0.36, rotate: -6 },
    ],
  ],
  /** Una sola bruma tranquila detrás de un saludo o tarjeta. */
  still: [
    [{ cx: 330, cy: 112, rx: 245, ry: 68, tone: 'sea', strength: 0.4, rotate: -3 }],
    [{ cx: 560, cy: 84, rx: 165, ry: 48, tone: 'light', strength: 0.3, rotate: 5 }],
  ],
  /** Nubes costeras serenas (Finanzas y cielo del chat): dos bandas vivas y equilibradas, sin apelotonarse. */
  tide: [
    [
      { cx: 235, cy: 110, rx: 290, ry: 64, tone: 'sea', strength: 0.44, rotate: -2 },
      { cx: 720, cy: 132, rx: 215, ry: 54, tone: 'sand', strength: 0.32, rotate: -4 },
    ],
    [
      { cx: 545, cy: 68, rx: 205, ry: 46, tone: 'sea', strength: 0.28, rotate: 2 },
      { cx: 155, cy: 74, rx: 145, ry: 36, tone: 'light', strength: 0.22, rotate: -4 },
    ],
  ],
}

/** Painted layers, by what they are (scene, seed, layer, colours, size): at most 24 kept that are not on screen. */
const painted = new PaintedCache(24, (url) => URL.revokeObjectURL(url))
/** Paintings asked for and not finished: asking again waits for the same one. */
const painting = new Map<string, Promise<string | null>>()
/** What could not be painted (the drawing with its filter stands in): not tried again while the app is open. */
const failed = new Set<string>()

/** When the page has a moment: after what it is doing now, never in the middle of a frame. */
function idle(run: () => void) {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => run(), { timeout: 600 })
  else setTimeout(() => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => run()) : run()), 150)
}
const queue = paintQueue(idle)

function paint(key: string, svg: () => string, scale: number): Promise<string | null> {
  const ready = painted.get(key)
  if (ready) return Promise.resolve(ready)
  if (failed.has(key)) return Promise.resolve(null)
  const going = painting.get(key)
  if (going) return going
  const job = queue(async () => {
    try {
      const img = new Image()
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg())}`
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = Math.round((BOX.w + 2 * SPILL.x) * scale)
      canvas.height = Math.round((BOX.h + 2 * SPILL.y) * scale)
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
      // The browser could not make the image: the same as any failure here (the drawing with its filter stands in).
      if (!blob) throw new Error('toBlob')
      const url = URL.createObjectURL(blob)
      // Pre-decode the raster PNG off the main thread so WebKit never stalls a frame when the layer fades in.
      const pre = new Image()
      pre.src = url
      await pre.decode().catch(() => undefined)
      painted.put(key, url)
      return url
    } catch {
      failed.add(key)
      return null
    }
  }).finally(() => painting.delete(key))
  painting.set(key, job)
  return job
}

/** The wash colours as the page has them now (they change with the light and dark theme). */
function readColors(): string {
  return readTones('wash')
}
/**
 * The colours of a wash that has to give light at night (a deck's cover, a chart seen large): by day the washes
 * themselves; by night lighter pigments (tokens.css `--glow-*`), the light leaning toward the lamp, because the night's
 * own washes are dark enough to stain the paper under `screen` instead of lighting it.
 */
function readGlow(): string {
  const strength = Number(getComputedStyle(document.documentElement).getPropertyValue('--glow-strength').trim()) || 1
  return `${readTones('glow')}|${strength}`
}
function readTones(kind: 'wash' | 'glow'): string {
  const style = getComputedStyle(document.documentElement)
  return TONES.map((tone) => style.getPropertyValue(`--${kind}-${tone}`).trim() || style.getPropertyValue(`--wash-${tone}`).trim() || '#999').join('|')
}
function onTheme(changed: () => void) {
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  media.addEventListener('change', changed)
  const seen = new MutationObserver(changed)
  seen.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return () => {
    media.removeEventListener('change', changed)
    seen.disconnect()
  }
}

/**
 * `size`: a scene's (the default), a card's (painted at half the scale) or a large one's, seen across the whole window
 * (more pixels and a finer grain). `glow`: by night it lights the paper (lighter pigments) instead of staining it.
 */
export function Wash({ scene = 'dawn', seed: asked = 4, size = 'scene', glow = false, className }: { scene?: keyof typeof SCENES; seed?: number; size?: 'scene' | 'card' | 'large'; glow?: boolean; className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const travel = useContext(SkyMotionContext)
  const viewPlace = useContext(ViewPlaceContext)
  const gusting = !!travel && !!viewPlace && travel.target === viewPlace && travel.seq > 0
  const gustParity = gusting ? (travel.seq % 2 === 0 ? 'a' : 'b') : undefined
  const gustStyle = gusting
    ? ({ ['--gust-dir' as string]: travel.dir, ['--gust-span' as string]: travel.span } as CSSProperties)
    : undefined
  const layers = SCENES[scene] ?? SCENES.dawn!
  const palette = useSyncExternalStore(onTheme, glow ? readGlow : readColors)
  const card = size === 'card'
  const seed = card ? ((asked % 12) + 12) % 12 : asked
  const scale = card ? CARD_SCALE : size === 'large' ? LARGE_SCALE : SCALE
  const grain = size === 'large' ? LARGE_GRAIN : 1
  const keys = layers.map((_, i) => `${scene}|${seed}|${i}|${palette}|${size}`)
  /** `null`: painting it failed; the drawing with its filter stands in. */
  const [urls, setUrls] = useState<(string | null | undefined)[]>(() => keys.map((k) => painted.get(k)))
  useEffect(() => {
    let alive = true
    // On screen: kept for as long as this wash shows it.
    const release = keys.map((k) => painted.hold(k))
    const tones = palette.split('|')
    const colors = Object.fromEntries(TONES.map((tone, k) => [tone, tones[k]!])) as Record<WashTone, string>
    // A glowing wash's pigment, loaded by as much as the theme asks (tokens.css --glow-strength), never past .95, and
    // eaten less by the grain when it is giving light.
    const load = Number(tones[TONES.length] ?? 1) || 1
    const loaded = load === 1 ? layers : layers.map((blots) => blots.map((b) => ({ ...b, strength: Math.min(0.95, b.strength * load) })))
    const bite = load > 1 ? BITE.glow : BITE.paper
    setUrls(keys.map((k) => painted.get(k)))
    void Promise.all(loaded.map((blots, i) => paint(keys[i]!, () => layerSvg(blots, seed, i, colors, scale, grain, bite), scale))).then((done) => alive && setUrls(done))
    return () => {
      alive = false
      for (const letGo of release) letGo()
    }
  }, [keys.join(' ')])
  return (
    <div className={`wash${className ? ` ${className}` : ''}`} data-gust={gustParity} style={gustStyle} aria-hidden="true">
      {layers.map((blots, i) => (
        <div key={i} className={`wash-travel wash-travel-${i}`}>
          <div className={`wash-layer wash-layer-${i}${urls[i] !== undefined ? ' is-ready' : ''}`}>
            {urls[i] ? (
              <svg viewBox={`0 0 ${BOX.w} ${BOX.h}`} preserveAspectRatio="xMidYMid slice">
                <image href={urls[i]!} x={-SPILL.x} y={-SPILL.y} width={BOX.w + 2 * SPILL.x} height={BOX.h + 2 * SPILL.y} preserveAspectRatio="none" />
              </svg>
            ) : urls[i] === null ? (
              <svg viewBox={`0 0 ${BOX.w} ${BOX.h}`} preserveAspectRatio="xMidYMid slice">
                <defs>
                  <filter id={`${uid}w${i}`} x="-25%" y="-40%" width="150%" height="180%" colorInterpolationFilters="sRGB">
                    <feTurbulence type="fractalNoise" baseFrequency="0.011 0.019" numOctaves="3" seed={seed + i * 11} result="warp" />
                    <feDisplacementMap in="SourceGraphic" in2="warp" scale="58" xChannelSelector="R" yChannelSelector="G" result="shape" />
                    <feGaussianBlur in="shape" stdDeviation="3.2" result="soft" />
                    <feTurbulence type="fractalNoise" baseFrequency={Math.round(0.62 * grain * 100) / 100} numOctaves="2" seed={seed + i * 5 + 3} result="grain" />
                    <feColorMatrix in="grain" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -1.25 1.32" result="pigment" />
                    <feComposite in="soft" in2="pigment" operator="in" />
                  </filter>
                </defs>
                <g filter={`url(#${uid}w${i})`}>
                  {blots.map((b, k) => (
                    <g key={k} transform={`rotate(${b.rotate ?? 0} ${b.cx} ${b.cy})`}>
                      <ellipse cx={b.cx} cy={b.cy} rx={b.rx} ry={b.ry} fill={`var(--wash-${b.tone})`} opacity={b.strength} />
                      <ellipse cx={b.cx} cy={b.cy} rx={b.rx * 0.97} ry={b.ry * 0.94} fill="none" stroke={`var(--wash-${b.tone})`} strokeWidth="7" opacity={b.strength * 0.55} />
                    </g>
                  ))}
                </g>
              </svg>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  )
}
