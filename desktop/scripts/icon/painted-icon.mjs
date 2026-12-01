// Fuente del icono de Faro. Su licencia es la AGPL-3.0-only con los términos adicionales de NOTICE.md: el nombre y
// el icono de Faro no se conceden como marca (sección 7). TRADEMARKS.md lo explica en palabras sencillas.
//
// Rasteriza el dibujo vectorial compartido para los catálogos nativos.
// Comparte composeIcon y la codificación PNG del generador original.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { svg, MARK } from './faro-art.mjs'

const LOOKS = ['light', 'dark', 'tinted']
const LAYERS = ['light-layer', 'dark-layer']
const J = JSON.stringify
const bytes = (url) => Buffer.from(url.split(',')[1], 'base64')
const dataUrl = (buffer) => 'data:image/png;base64,' + buffer.toString('base64')

async function prepare(ctx) {
  const sources = Object.fromEntries(
    [...LOOKS, ...LAYERS].map((look) => [look, 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg(look.split('-')[0], { transparent: look.endsWith('-layer') }))])
  )
  await ctx.run(`
    if (!A.painted) {
      const sources = ${J(sources)}
      A.painted = {}
      for (const [look, src] of Object.entries(sources)) {
        const img = new Image(); img.src = src; await img.decode()
        if (img.naturalWidth !== img.naturalHeight) throw new Error('El maestro debe ser cuadrado: ' + look)
        const c = document.createElement('canvas'); c.width = c.height = 1024
        const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'
        g.drawImage(img, 0, 0, 1024, 1024)
        // El catálogo tintado exige luminancia, sin crominancia residual de la codificación del maestro.
        if (look === 'tinted') {
          const pixels = g.getImageData(0, 0, 1024, 1024)
          for (let i = 0; i < pixels.data.length; i += 4) {
            const y = Math.round(0.2126 * pixels.data[i] + 0.7152 * pixels.data[i + 1] + 0.0722 * pixels.data[i + 2])
            pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = y
          }
          g.putImageData(pixels, 0, 0)
        }
        A.painted[look] = c
      }
    }
  `)
}

async function render(ctx, look, { size = 1024, frame = 'square', opaque = false } = {}) {
  await prepare(ctx)
  const result = await ctx.run(`
    let art = A.painted[${J(look)}]
    // Mate: sin el filo de luz del borde; el papel es plano y el dibujo, una sola tinta.
    const c = M.composeIcon(art, { size: ${size}, platform: ${J(frame)}, edge: false })
    if (!${opaque}) return png(c)
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    let s = ''
    for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000))
    return btoa(s)
  `)
  return opaque ? ctx.opaquePng({ rgba: Buffer.from(result, 'base64'), size }) : bytes(result)
}

export async function buildPaintedIcon(ctx) {
  const at = (p) => join(ctx.root, p)
  // Respaldo .icns para macOS < 26: el faro marfil sobre el degradado neutro oscuro.
  ctx.write(at('desktop/build/icon.png'), await render(ctx, 'dark', { frame: 'mac' }))
  // Icon Composer (macOS 26+): capas transparentes para que macOS aplique el papel cálido en claro y el `system-dark`
  // nativo del sistema en modo oscuro y tintado (idéntico al resto de apps nativas de Apple).
  const composer = at('desktop/build/AppIcon.icon')
  ctx.write(join(composer, 'Assets', 'painted-light.png'), await render(ctx, 'light-layer'))
  ctx.write(join(composer, 'Assets', 'painted-dark.png'), await render(ctx, 'dark-layer'))
  const icon = {
    'fill-specializations': [
      { value: { 'automatic-gradient': 'srgb:0.99216,0.98824,0.97647,1.00000' } },
      { appearance: 'dark', value: 'system-dark' }
    ],
    groups: [{
      layers: [{
        'image-name-specializations': [
          { value: 'painted-light.png' },
          { appearance: 'dark', value: 'painted-dark.png' },
          { appearance: 'tinted', value: 'painted-dark.png' }
        ],
        name: 'Faro',
        glass: false
      }],
      shadow: { kind: 'none', opacity: 0 },
      translucency: { enabled: false, value: 0.5 },
      specular: false
    }],
    'supported-platforms': { squares: ['macOS'] }
  }
  ctx.write(join(composer, 'icon.json'), J(icon, null, 2) + '\n')
  // iOS / iPadOS: claro opaco sobre papel cálido; oscuro transparente (iOS pinta su fondo oscuro nativo idéntico
  // al del resto de apps); tintado opaco en luminancia sobre negro.
  const ios = at('mobile/ios/App/App/Assets.xcassets/AppIconFaro.appiconset')
  ctx.write(join(ios, 'AppIcon-512@2x.png'), await render(ctx, 'light', { opaque: true }))
  ctx.write(join(ios, 'AppIcon-dark.png'), await render(ctx, 'dark-layer', { opaque: false }))
  ctx.write(join(ios, 'AppIcon-tinted.png'), await render(ctx, 'tinted', { opaque: true }))
  const names = { light: 'AppIcon-512@2x.png', dark: 'AppIcon-dark.png', tinted: 'AppIcon-tinted.png' }
  ctx.write(join(ios, 'Contents.json'), JSON.stringify({
    images: LOOKS.map((look) => ({
      ...(look === 'light' ? {} : { appearances: [{ appearance: 'luminosity', value: look }] }),
      filename: names[look], idiom: 'universal', platform: 'ios', size: '1024x1024'
    })),
    info: { author: 'xcode', version: 1 }
  }, null, 2) + '\n')
  const launch = at('mobile/ios/App/App/Assets.xcassets/LaunchMarkFaro.imageset')
  for (const look of ['light', 'dark']) {
    const source = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg(look, { mark: true }))
    for (const scale of [1, 2, 3]) {
      const image = await ctx.run(`
        const icon = new Image()
        icon.src = ${J(source)}
        await icon.decode()
        const canvas = document.createElement('canvas')
        canvas.width = ${MARK.w * scale}
        canvas.height = ${MARK.h * scale}
        canvas.getContext('2d').drawImage(icon, 0, 0, canvas.width, canvas.height)
        return png(canvas)
      `)
      ctx.write(join(launch, `launch-mark${look === 'dark' ? '-dark' : ''}@${scale}x.png`), bytes(image))
    }
  }
  console.log('✓ Faro: Mac (system-dark) e iPhone/iPad (oscuro nativo transparente), claro / oscuro / tintado')
}

export async function previewPaintedIcon(ctx, dir) {
  mkdirSync(dir, { recursive: true })
  const pictures = {}
  for (const look of LOOKS) {
    pictures[look] = {}
    for (const size of [1024, 128, 64, 32, 16]) {
      const p = await render(ctx, look, { size, frame: 'mac' })
      pictures[look][size] = p
      ctx.write(join(dir, `faro-mac-${look}-${size}.png`), p)
    }
    pictures[look].ios = await render(ctx, look)
    ctx.write(join(dir, `faro-iphone-${look}-1024.png`), pictures[look].ios)
  }
  const img = (p, s, cls = '') => `<img class="${cls}" src="${dataUrl(p)}" width="${s}" height="${s}">`
  const tile = (look, title) => `<article class="${look}"><p>${title}</p>${img(pictures[look][1024], 292)}
    <div class="small">${[64, 32, 16].map((s) => img(pictures[look][s], s)).join('')}</div></article>`
  const html = `<!doctype html><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;padding:36px 48px;background:#d9d3c8;color:#2b2824;font:16px -apple-system,system-ui}
    h1{font:500 34px Georgia,serif;margin:0 0 8px}header>p{margin:0 0 28px;color:#706c64}
    .pair{display:flex;gap:24px}article{width:420px;border-radius:28px;display:flex;flex-direction:column;align-items:center;padding:24px;background:#efeae0}
    article.dark{background:#181614;color:#ede7db}article>p{margin:0;font-size:13px;letter-spacing:.07em;text-transform:uppercase}
    .small{height:76px;display:flex;gap:24px;align-items:center;justify-content:center}
    .phone{margin-top:26px;display:flex;align-items:center;gap:24px;color:#5a554d}.phone img{border-radius:22.4%}
    .phone span{margin-right:14px}.tinted{background:#171717}
  </style><header><h1>Faro, a una línea.</h1><p>Tinta china sobre papel mate · hueso sobre tinta · sin degradados ni brillos</p></header>
    <div class="pair">${tile('light','Claro')}${tile('dark','Oscuro')}</div>
    <div class="phone"><span>iPhone</span>${img(pictures.light.ios, 76)}${img(pictures.dark.ios, 76)}${img(pictures.tinted.ios, 76)}<span>Claro, oscuro y tintado</span></div>`
  // capture() usa un renderer oculto; el PNG no requiere abrir ninguna aplicación personal.
  await ctx.capture(html, join(dir, 'faro-icon-review.png'), 984)
}
