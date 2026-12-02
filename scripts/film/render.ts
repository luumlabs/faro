// El corto animado de Faro. Lo pinta fotograma a fotograma una página OCULTA de Electron (canvas), lo codifica en
// H.264 con su música original sintetizada (score.ts) y escribe el MP4. No abre ventanas, no suena y no usa ffmpeg.
//
//   node scripts/film/render.ts --lang en              el corto entero → scripts/film/work/faro-corto-en.mp4,
//                                                      su versión ligera (-ligero, 720p) y la hoja de contactos
//   node scripts/film/render.ts --lang es              lo mismo, con los rótulos y las capturas en español
//   node scripts/film/render.ts --stills 3,12.5,30     solo esos instantes, como PNG (work/stills/)
//   node scripts/film/render.ts --range 9:18           solo ese tramo
//   node scripts/film/render.ts --fps 12 --silent      borrador rápido, sin sonido
//   node scripts/film/render.ts --hero 17.2            un fotograma a tamaño completo (work/<nombre>-hero.png)
//   node scripts/film/render.ts --media --lang en      las imágenes del README (fotograma, capturas, iPhone) → work/media-en/
//                                                      (con --loop, también el bucle del haz; --hero 13.3 elige el fotograma).
//                                                      Necesitan las capturas a 1280×800: shots.ts --readme --lang en|es.
//                                                      Luego: cp scripts/film/work/media-en/*.png .github/media/
//                                                      (y tour/*.gif a .github/media/tour/; las de español, a .github/media/es/)
//   node scripts/film/render.ts --score                solo la música → work/faro-corto-musica.wav, y sus niveles
//   node scripts/film/render.ts --cut 37.0:74.4 --title-card --size 720 --bitrate 1500000 --audio 96000 --lang en
//                                                      el recorrido del README (≈ 38,4 s, menos de 10 MB): un tramo con
//                                                      su propia música y su tarjeta de título → work/faro-tour-en.mp4
//   node scripts/film/render.ts --media --clips --lang en   los GIF de cada momento → work/media-en/tour/*.gif
//                                                      (--only navega,pagar: solo esos)
//   node scripts/film/render.ts --hero-still 16.6 --clean --lang en   el fotograma del README, en la franja → hero.jpg
//   node scripts/film/render.ts --hero-gif --lang en  la cabecera del README: el faro se enciende y su haz ordena el mar
//                                                      (sin rótulos: vale para los dos idiomas) → work/media-en/hero.gif
//   node scripts/film/render.ts --social --lang en     la imagen para compartir el repositorio → work/media-en/social.jpg
//   node scripts/film/render.ts --buttons --lang en    los tres botones dibujados de la cabecera → work/media-en/btn-*.png
//   node scripts/film/render.ts --demo-media           lo que el rodaje deja en su «Mac» inventada (shots.ts lo pide solo)
//   … --name otro   --bitrate 14000000   --no-light (sin versión ligera)   --clean (sin rótulos)   --out carpeta
//
// Antes hacen falta las capturas de la app (una vez por idioma): node scripts/film/shots.ts --lang en|es
// El guion, con sus tiempos, está en la cabecera de film.ts; los rótulos, en text.ts.
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCompositor } from './compositor/host.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (name: string): string | null => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const outDir = resolve(opt('--out') ?? join(HERE, 'work'))
mkdirSync(outDir, { recursive: true })
const lang = opt('--lang') === 'es' ? 'es' : 'en'
const range = opt('--range')?.split(':').map(Number) ?? null
const cut = opt('--cut')?.split(':').map(Number) ?? null
const draft = !!range || !!opt('--fps') || args.includes('--silent')
const payload = {
  name: opt('--name') ?? (cut ? `faro-tour-${lang}` : draft ? `borrador-${lang}` : `faro-corto-${lang}`),
  lang,
  stills: opt('--stills')?.split(',').map(Number) ?? null,
  range,
  fps: opt('--fps') ? Number(opt('--fps')) : null,
  silent: args.includes('--silent'),
  bitrate: opt('--bitrate') ? Number(opt('--bitrate')) : 14_000_000,
  light: !draft && !cut && !args.includes('--no-light'),
  hero: opt('--hero') ? Number(opt('--hero')) : null,
  loop: null,
  score: args.includes('--score'),
  media: args.includes('--media'),
  clean: args.includes('--clean'),
  loopImage: args.includes('--loop'),
  cut,
  titleCard: args.includes('--title-card'),
  size: opt('--size') ? Number(opt('--size')) : null,
  audio: opt('--audio') ? Number(opt('--audio')) : null,
  clips: args.includes('--clips'),
  only: opt('--only')?.split(',') ?? null,
  social: args.includes('--social'),
  buttons: args.includes('--buttons'),
  heroStill: opt('--hero-still') ? Number(opt('--hero-still')) : null,
  heroGif: args.includes('--hero-gif'),
  demoMedia: args.includes('--demo-media'),
}
const t0 = Date.now()
const result = await runCompositor({
  entry: join(HERE, 'page.ts'),
  workDir: join(HERE, 'work', 'assets'),
  outDir,
  payload,
  onLog: (m) => console.log(JSON.stringify(m))
})
console.log(JSON.stringify(result), `· ${((Date.now() - t0) / 1000).toFixed(1)} s`)
