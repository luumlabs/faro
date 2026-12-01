// Fuente del icono de Faro. Su licencia es la AGPL-3.0-only con los términos adicionales de NOTICE.md: el nombre y
// el icono de Faro no se conceden como marca (sección 7). TRADEMARKS.md lo explica en palabras sencillas.
//
// Máscara squircle de macOS (824 en 1024 con sombra suave) y reducción escalonada de alta calidad para empaquetar
// los maestros pintados de artwork/ en build-icons.mjs / painted-icon.mjs.

export const BOX = 824

const rad = (deg) => (deg * Math.PI) / 180
const f = (n) => Number(n.toFixed(2))

/** Rectángulo con esquinas continuas (el «suavizado de esquinas» de Figma, 0.6 ≈ el de Apple). */
export function squirclePath(x, y, w, h, r, s = 0.6) {
  const p = (1 + s) * r
  const arcMeasure = 90 * (1 - s)
  const arc = Math.sin(rad(arcMeasure / 2)) * r * Math.SQRT2
  const alpha = (90 - arcMeasure) / 2
  const p34 = r * Math.tan(rad(alpha / 2))
  const beta = 45 * s
  const c = p34 * Math.cos(rad(beta))
  const d = c * Math.tan(rad(beta))
  const b = (p - arc - c - d) / 3
  const a = 2 * b
  const [A, AB, ABC, BC, C, D, R, L] = [a, a + b, a + b + c, b + c, c, d, r, arc].map(f)
  return [
    `M${f(x + p)} ${f(y)}H${f(x + w - p)}`,
    `c${A} 0 ${AB} 0 ${ABC} ${D}a${R} ${R} 0 0 1 ${L} ${L}c${D} ${C} ${D} ${BC} ${D} ${ABC}`,
    `V${f(y + h - p)}`,
    `c0 ${A} 0 ${AB} ${-D} ${ABC}a${R} ${R} 0 0 1 ${-L} ${L}c${-C} ${D} ${-BC} ${D} ${-ABC} ${D}`,
    `H${f(x + p)}`,
    `c${-A} 0 ${-AB} 0 ${-ABC} ${-D}a${R} ${R} 0 0 1 ${-L} ${-L}c${-D} ${-C} ${-D} ${-BC} ${-D} ${-ABC}`,
    `V${f(y + p)}`,
    `c0 ${-A} 0 ${-AB} ${D} ${-ABC}a${R} ${R} 0 0 1 ${L} ${-L}c${C} ${-D} ${BC} ${-D} ${ABC} ${-D}Z`,
  ].join('')
}

export const MASK = squirclePath(0, 0, BOX, BOX, 185.4)

function makeCanvas(size) {
  const c = document.createElement('canvas')
  c.width = c.height = size
  return c
}

/**
 * Coloca el arte en el lienzo del icono: 'mac' (squircle de 824 en (100,100) de 1024, con sombra) o
 * 'square' (el cuadro tal cual, a sangre: iPhone, iPad, Icon Composer).
 */
export function composeIcon(art, { size, platform = 'mac', edge = false }) {
  const c = makeCanvas(size)
  const g = c.getContext('2d')
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'
  const s = size / 1024
  const down = (src, target) => {
    while (src.width > target * 2.2) {
      const h = makeCanvas(Math.round(src.width / 2))
      const hg = h.getContext('2d')
      hg.imageSmoothingQuality = 'high'
      hg.drawImage(src, 0, 0, h.width, h.height)
      src = h
    }
    return src
  }
  if (platform === 'square') {
    g.drawImage(down(art, size), 0, 0, size, size)
    return c
  }
  const box = { x: 100, y: 100, s: 824 }
  const k = box.s / BOX
  const mask = new Path2D(MASK)
  const at = (dx, dy) => g.setTransform(s * k, 0, 0, s * k, (box.x + dx) * s, (box.y + dy) * s)
  g.save()
  at(0, 12)
  g.filter = `blur(${14 * s}px)`
  g.globalAlpha = 0.28
  g.fill(mask)
  g.restore()
  g.save()
  at(0, 3)
  g.filter = `blur(${3 * s}px)`
  g.globalAlpha = 0.14
  g.fill(mask)
  g.restore()
  g.save()
  at(0, 0)
  g.clip(mask)
  g.setTransform(1, 0, 0, 1, 0, 0)
  const target = box.s * s
  g.drawImage(down(art, target), box.x * s, box.y * s, target, target)
  at(0, 0)
  if (size >= 64 && edge) {
    g.strokeStyle = 'rgba(255,255,255,0.35)'
    g.lineWidth = 5
    g.stroke(mask)
  }
  g.restore()
  return c
}
