import { useContext, type CSSProperties } from 'react'
import './art.css'
import { SkyMotionContext, ViewActiveContext, ViewPlaceContext } from './sky-motion.ts'

/*
 * Palomitas minimalistas en trazo caligráfico tipo «check» / gaviota estilizada: un solo trazo fino de tinta con
 * puntas redondeadas (sin cuerpo realista) cuyas alas se articulan con flexibilidad real en muñecas y puntas
 * (dos aleteos fluidos con arrastre aerodinámico → planeo sereno), fundiéndose suavemente en el horizonte.
 */
type BirdSpec = {
  id: string
  width: number
  top: string
  dur: string
  delay: string
  cycle: string
  cycleBegin: string
  opacity: number
  dir: 'ltr' | 'rtl'
}

const HEADER_BIRDS: BirdSpec[] = [
  { id: 'a', width: 28, top: '21%', dur: '46s', delay: '-13s', cycle: '5.8s', cycleBegin: '0s', opacity: 0.44, dir: 'ltr' },
  { id: 'b', width: 20, top: '31%', dur: '58s', delay: '-19s', cycle: '6.4s', cycleBegin: '-2.3s', opacity: 0.3, dir: 'ltr' },
  { id: 'c', width: 16, top: '14%', dur: '72s', delay: '-36s', cycle: '7.1s', cycleBegin: '-3.8s', opacity: 0.22, dir: 'rtl' },
]

const CHAT_BIRDS: BirdSpec[] = [
  { id: 'a', width: 24, top: '13%', dur: '54s', delay: '-16s', cycle: '6.2s', cycleBegin: '0s', opacity: 0.36, dir: 'ltr' },
  { id: 'b', width: 17, top: '23%', dur: '68s', delay: '-42s', cycle: '6.9s', cycleBegin: '-2.9s', opacity: 0.22, dir: 'rtl' },
]

// 7 poses de un solo trazo caligráfico (4 cúbicas idénticas, sin espacios para i18n-scan) en viewBox 48×32:
// P1 alza alta en «check» · P2 impulso de hombros con puntas flexibles · P3 arco amplio de bajada ·
// P4 batida profunda con empuje hacia arriba · P5 recuperación suave · P6/P6b planeo sereno en trazo tipo check.
const P1 = 'M8.5,6.2C11.8,7.2,14.8,9.8,17.2,12.8C19.2,15.3,20.8,17.4,22,18.6C23.5,17,25.6,14.1,28.4,11.2C31.6,7.9,35.6,5.5,39.8,4.6'
const P2 = 'M5.5,10.6C9.5,8.4,13.6,9.4,16.8,12.6C19,14.8,20.6,16.4,22,17.2C23.8,16,26.2,13.1,29.6,10.6C33.4,7.8,37.8,7.6,42.2,9.8'
const P3 = 'M4.5,15.8C8.8,11.8,13.4,11.4,16.8,14C19,15.6,20.6,16.6,22,16.2C23.8,15.2,26.4,12.6,30.4,12.2C34.8,11.8,39,13.4,43.2,15.6'
const P4 = 'M7.5,23.8C10.2,18.2,13.6,14.8,17,14.4C19.2,14.2,20.8,15.2,22,16C23.6,14.9,26,13.8,29.4,14.4C33.4,15.1,36.8,18.8,40.2,24.4'
const P5 = 'M7.2,19.6C10.4,18.2,13.6,15.6,16.8,15.2C19,15,20.6,16,22,16.8C23.8,15.6,26.2,14.4,29.8,15C33.6,15.6,37,18,40.4,20'
const P6 = 'M6.5,13.8C10.5,11.6,14.2,12.2,17.2,14.6C19.2,16.2,20.8,17.4,22,17.8C23.8,16.6,26.6,13.6,30.4,11.4C34.2,9.2,38,8.6,41.8,9'
const P6B = 'M6.8,14.6C10.8,12.5,14.4,13,17.2,15.2C19.2,16.6,20.8,17.8,22,18.2C23.8,17,26.6,14.2,30.4,12.2C34.2,10.2,38,9.8,41.6,10.2'

// Ritmo natural: 2 aleteos articulados y fluidos (0%–50%) seguidos de un planeo ligero con leve respiración (50%–100%).
const WING_SEQ = `${P6};${P1};${P2};${P3};${P4};${P5};${P1};${P2};${P3};${P4};${P5};${P6};${P6B};${P6}`
const KEY_TIMES = '0;0.05;0.10;0.15;0.20;0.26;0.31;0.36;0.41;0.46;0.52;0.60;0.80;1'
const KEY_SPLINES =
  '0.4 0 0.6 1;0.35 0 0.55 1;0.3 0 0.55 1;0.35 0 0.6 1;0.4 0 0.6 1;0.4 0 0.6 1;0.35 0 0.55 1;0.3 0 0.55 1;0.35 0 0.6 1;0.4 0 0.6 1;0.35 0 0.65 1;0.42 0 0.58 1;0.42 0 0.58 1'

export function SkyBirds({ variant = 'header' }: { variant?: 'header' | 'chat' }) {
  const birds = variant === 'chat' ? CHAT_BIRDS : HEADER_BIRDS
  const travel = useContext(SkyMotionContext)
  const viewPlace = useContext(ViewPlaceContext)
  const viewActive = useContext(ViewActiveContext)
  const gusting = !!travel && !!viewPlace && travel.target === viewPlace && travel.seq > 0
  const gustParity = gusting ? (travel.seq % 2 === 0 ? 'a' : 'b') : undefined
  const gustStyle = gusting
    ? ({ ['--gust-dir' as string]: travel.dir, ['--gust-span' as string]: travel.span } as CSSProperties)
    : undefined
  const reduced =
    typeof window !== 'undefined' &&
    (document.documentElement.hasAttribute('data-still') ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

  return (
    <div className={`sky-birds sky-birds-${variant}`} data-gust={gustParity} style={gustStyle} aria-hidden="true">
      {birds.map((b) => (
        <span
          key={b.id}
          className={`sky-bird sky-bird-${b.dir}`}
          style={{
            top: b.top,
            width: b.width,
            ['--bird-opacity' as string]: b.opacity,
            animationDuration: b.dur,
            animationDelay: b.delay,
          }}
        >
          <svg className="sky-bird-svg" viewBox="0 0 48 32" fill="none">
            <g transform={b.dir === 'rtl' ? 'translate(48 0) scale(-1 1)' : undefined}>
              <path
                d={P6}
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {!reduced && viewActive && (
                  <animate
                    attributeName="d"
                    values={WING_SEQ}
                    dur={b.cycle}
                    begin={b.cycleBegin}
                    repeatCount="indefinite"
                    calcMode="spline"
                    keyTimes={KEY_TIMES}
                    keySplines={KEY_SPLINES}
                  />
                )}
              </path>
            </g>
          </svg>
        </span>
      ))}
    </div>
  )
}
