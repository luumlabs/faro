import { GALLERY, SHORE, LIGHT, MARK_BOX, ROOF, TOWER } from '../../../shared/faro-mark.ts'
import './art.css'

const original = { roof: ROOF, gallery: GALLERY, tower: TOWER, light: LIGHT }

// Bend the original Bézier contours a fraction of a brush width. Nearby control points
// move together, so each exposure keeps the contact and taper of the original ink.
function exposure(lean: number, pressure: number) {
  const ink = (path: string, height: number, spread: number) =>
    path.replace(/(-?[\d.]+)\s+(-?[\d.]+)/g, (_, rawX, rawY) => {
      const x = Number(rawX), y = Number(rawY)
      const offGround = Math.max(0, (21 - y) / 18)
      const dx = lean * offGround + spread * (x - 12) + .08 * pressure * Math.sin(y * .8)
      const dy = pressure * height * Math.sin((x - 6) * .55) + .07 * lean * Math.cos(y)
      return `${(x + dx).toFixed(2)} ${(y + dy).toFixed(2)}`
    })
  return {
    roof: ink(ROOF, .26, .018 * pressure),
    gallery: ink(GALLERY, .16, -.022 * pressure),
    tower: ink(TOWER, .13, .012 * pressure),
    light: ink(LIGHT, .33, .16 * pressure),
  }
}

const exposures = [original, exposure(-.32, -.9), exposure(.19, 1), exposure(.33, .25)]

export function Beacon({ lit = true, animated = false }: { lit?: boolean; animated?: boolean }) {
  return <>
    <path d={SHORE} fill="currentColor" />
    {(animated ? exposures : [original]).map((ink, i) => (
      <g className={animated ? `ink-frame ink-frame-${i}` : undefined} key={i} fill="currentColor">
        <path d={ink.roof} /><path d={ink.gallery} /><path d={ink.tower} />
        <path d={ink.light} fill="var(--beam)" opacity={lit ? 1 : .35} />
      </g>
    ))}
  </>
}

export function Lighthouse({ size = 132, lit = true, working = false, className = '' }: { size?: number; lit?: boolean; working?: boolean; className?: string }) {
  return (
    <div className={`lighthouse${lit ? ' lit' : ''}${working ? ' working' : ''} ${className}`} style={{ width: size, height: size }} aria-hidden="true">
      <svg className="lh-drawing" viewBox={MARK_BOX}><Beacon lit={lit} animated={size >= 24} /></svg>
    </div>
  )
}
