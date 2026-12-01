// La página (oculta) que pinta el corto: fotogramas → H.264, partitura → AAC, y el MP4. También saca fotogramas
// sueltos, la hoja de contactos, la versión ligera, el corte corto del README (con su tarjeta de título), los GIF de
// cada momento, la imagen para compartir y lo que el rodaje necesita antes de las capturas (la acuarela del Teide y el
// haz en vídeo). La lanza render.ts dentro del compositor (compositor/host.ts).
import { vt } from './compositor/bridge.ts'
import { encodeAac, H264Encoder, h264Codec } from './compositor/encode.ts'
import { muxMp4 } from './compositor/mp4/muxer.ts'
import { BARS, FPS, H, W } from './engine/core.ts'
import { finishKit, sheet } from './engine/paint.ts'
import { DURATION, drawFilm, initFilm, setCaptions, titleCard } from './film.ts'
import { makeButtons, makeClips, makeHeroGif, makeMedia, makeSocial } from './media.ts'
import { drawLoop } from './scenes/close.ts'
import { paintAnaga, paintProof, paintTeide } from './scenes/teide.ts'
import { renderScore } from './score.ts'
import { WORDS, type Lang } from './text.ts'

interface Job {
  clean?: boolean
  media?: boolean
  loopImage?: boolean
  score?: boolean
  name: string
  lang: Lang
  stills: number[] | null
  range: [number, number] | null
  fps: number | null
  silent: boolean
  bitrate: number
  light: boolean
  hero: number | null
  loop: [number, number] | null
  /** Un tramo con su propia música (entra y sale suave) y, delante, la tarjeta de título: el recorrido del README. */
  cut?: [number, number] | null
  titleCard?: boolean
  /** Alto del vídeo (720 → 1280×720), su bitrate de audio. */
  size?: number | null
  audio?: number | null
  clips?: boolean
  only?: string[] | null
  social?: boolean
  buttons?: boolean
  heroStill?: number | null
  heroGif?: boolean
  demoMedia?: boolean
}

const blob = async (c: OffscreenCanvas, type = 'image/png', quality?: number): Promise<Uint8Array> => new Uint8Array(await (await c.convertToBlob({ type, quality })).arrayBuffer())
/** Los recursos (capturas de la app y sus medidas) llegan por vt://work/… */
const load = async (path: string): Promise<Response> => fetch(`vt://work/${path}`)

export async function run(): Promise<void> {
  try {
    const job = (await vt.job()) as Job
    if (job.score) {
      // solo la música: sus niveles por familias y un WAV para escucharla
      const score = await renderScore(DURATION, true)
      const n = score.channels[0].length
      const wav = new DataView(new ArrayBuffer(44 + n * 4))
      const str = (o: number, t: string): void => [...t].forEach((c, i) => wav.setUint8(o + i, c.charCodeAt(0)))
      str(0, 'RIFF'); wav.setUint32(4, 36 + n * 4, true); str(8, 'WAVEfmt '); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 2, true)
      wav.setUint32(24, score.sampleRate, true); wav.setUint32(28, score.sampleRate * 4, true); wav.setUint16(32, 4, true); wav.setUint16(34, 16, true); str(36, 'data'); wav.setUint32(40, n * 4, true)
      for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) wav.setInt16(44 + i * 4 + c * 2, Math.max(-1, Math.min(1, score.channels[c][i])) * 32767, true)
      await vt.write('faro-corto-musica.wav', new Uint8Array(wav.buffer))
      vt.done({ lufs: score.lufs, peak: score.peak, levels: score.levels })
      return
    }
    finishKit()
    if (job.demoMedia) {
      // lo que el rodaje deja en la «Mac» inventada: acuarelas del Teide y Anaga, dos pasos de prueba y el haz en vídeo
      const teide = paintTeide()
      await vt.write('assets/demo-media/teide.png', await blob(teide))
      await vt.write('assets/demo-media/anaga.png', await blob(paintAnaga()))
      for (const l of ['es', 'en'] as const) {
        await vt.write(`assets/demo-media/paso-1-${l}.png`, await blob(paintProof(1, l)))
        await vt.write(`assets/demo-media/paso-2-${l}.png`, await blob(paintProof(2, l)))
      }
      const VW = 1280
      const VH = 720
      const fps = 30
      const big = sheet(W, H)
      const small = sheet(VW, VH)
      const enc = new H264Encoder({ width: VW, height: VH, fps, bitrate: 2_000_000, gop: 1, codec: h264Codec(VW, VH, fps) })
      await enc.configure()
      for (let i = 0; i < fps * 4; i++) {
        drawLoop(big.ctx, i / (fps * 8))
        small.ctx.imageSmoothingQuality = 'high'
        small.ctx.drawImage(big.canvas, 0, 0, VW, VH)
        await enc.add(small.canvas)
      }
      await vt.write('assets/demo-media/faro.mp4', muxMp4({ video: await enc.finish() }))
      vt.done({ demoMedia: true })
      return
    }
    await initFilm(job.lang, load)
    if (job.social) {
      vt.done({ social: await makeSocial(job.lang) })
      return
    }
    if (job.buttons) {
      vt.done({ buttons: await makeButtons(job.lang) })
      return
    }
    if (job.heroGif) {
      vt.done({ hero: await makeHeroGif(job.lang) })
      return
    }
    if (job.clips) {
      vt.done({ clips: await makeClips(job.lang, job.only ?? null) })
      return
    }
    if (job.heroStill != null) {
      // el fotograma del README (y el cartel del corto), recortado a la franja del panorámico, en JPEG
      const { canvas, ctx } = sheet(W, H)
      drawFilm(ctx, job.heroStill, Math.round(job.heroStill * FPS))
      const out = sheet(1600, 670)
      out.ctx.imageSmoothingQuality = 'high'
      out.ctx.drawImage(canvas, 0, BARS, W, H - BARS * 2, 0, 0, 1600, 670)
      const jpg = await blob(out.canvas, 'image/jpeg', 0.82)
      await vt.write(`media-${job.lang}/hero.jpg`, jpg)
      vt.done({ heroStill: job.heroStill, kb: Math.round(jpg.length / 1000) })
      return
    }
    if (job.media) {
      vt.done({ media: await makeMedia(job.lang, load, job.hero ?? 13.3, !!job.loopImage) })
      return
    }
    const { canvas, ctx } = sheet(W, H)
    if (job.clean) setCaptions(false)
    if (job.stills) {
      // cada instante a tamaño completo y, para mirarlos de un vistazo, una hoja con todos
      const TW = 640
      const TH = 360
      const cols = Math.min(3, job.stills.length)
      const hoja = sheet(cols * (TW + 6) + 6, Math.ceil(job.stills.length / cols) * (TH + 6) + 6)
      hoja.ctx.fillStyle = '#12100e'
      hoja.ctx.fillRect(0, 0, hoja.canvas.width, hoja.canvas.height)
      hoja.ctx.font = '15px ui-monospace, Menlo, monospace'
      for (const [k, t] of job.stills.entries()) {
        drawFilm(ctx, t, Math.round(t * FPS))
        await vt.write(`stills/${job.name}-${t.toFixed(2).padStart(5, '0')}.png`, await blob(canvas))
        const x = 6 + (k % cols) * (TW + 6)
        const y = 6 + Math.floor(k / cols) * (TH + 6)
        hoja.ctx.imageSmoothingQuality = 'high'
        hoja.ctx.drawImage(canvas, x, y, TW, TH)
        hoja.ctx.fillStyle = 'rgba(0,0,0,0.55)'
        hoja.ctx.fillRect(x, y, 62, 22)
        hoja.ctx.fillStyle = '#ece5d6'
        hoja.ctx.fillText(`${t.toFixed(1)} s`, x + 6, y + 16)
      }
      await vt.write(`stills/${job.name}-hoja.jpg`, await blob(hoja.canvas, 'image/jpeg', 0.86))
      vt.done({ stills: job.stills.length })
      return
    }
    if (job.hero !== null) {
      // el mejor fotograma, para el README: a 1600×900, en JPEG de alta calidad dentro de un PNG no cabría en 600 KB
      drawFilm(ctx, job.hero, Math.round(job.hero * FPS))
      await vt.write(`${job.name}-hero.png`, await blob(canvas))
      vt.done({ hero: job.hero })
      return
    }
    const fps = job.fps ?? FPS
    const span = job.cut ?? job.range
    const from = span ? span[0] : 0
    const to = span ? Math.min(DURATION, span[1]) : DURATION
    // la tarjeta de título va delante del tramo (GitHub no deja poner un cartel a un vídeo): un segundo
    const card = job.titleCard ? 1.0 : 0
    const first = Math.round((from - card) * fps)
    const last = Math.round(to * fps)
    let audio
    let audioLight
    if (!job.silent) {
      const score = await renderScore(DURATION)
      const a = Math.round(Math.max(0, from - card) * score.sampleRate)
      const b = Math.round(to * score.sampleRate)
      const cut = score.channels.map((c) => c.slice(a, b))
      // un corte entra y sale suave, con su propia música
      if (job.cut) {
        const n = cut[0].length
        const fin = Math.round(0.6 * score.sampleRate)
        const fout = Math.round(1.4 * score.sampleRate)
        for (const c of cut) {
          for (let i = 0; i < fin; i++) c[i] *= i / fin
          for (let i = 0; i < fout; i++) c[n - 1 - i] *= i / fout
        }
      }
      audio = await encodeAac(cut, score.sampleRate, job.audio ?? 192_000, 2112)
      if (job.light) audioLight = await encodeAac(cut, score.sampleRate, 128_000, 2112)
      vt.log({ step: 'música', lufs: score.lufs, peak: score.peak })
    }
    // a otro tamaño (el corte del README va a 1280×720): se pinta a 1080p y se reduce
    const OW = job.size ? Math.round((job.size * 16) / 9 / 2) * 2 : W
    const OH = job.size ?? H
    const resized = OW !== W ? sheet(OW, OH) : null
    const enc = new H264Encoder({ width: OW, height: OH, fps, bitrate: job.bitrate, gop: 2, codec: h264Codec(OW, OH, fps) })
    await enc.configure()
    // la versión ligera se codifica a la vez, a 1280×720
    const LW = 1280
    const LH = 720
    const small = job.light ? sheet(LW, LH) : null
    const encLight = job.light ? new H264Encoder({ width: LW, height: LH, fps, bitrate: 2_350_000, gop: 2, codec: h264Codec(LW, LH, fps) }) : null
    await encLight?.configure()
    const thumbs: { t: number; bitmap: ImageBitmap }[] = []
    const TW = 240
    const TH = 135
    const every = Math.max(1, Math.round(fps * (to - from > 30 ? 1.5 : 0.5)))
    const t0 = performance.now()
    const words = WORDS[job.lang]
    for (let i = first; i < last; i++) {
      const t = i / fps
      if (t < from) titleCard(ctx, words.tour, (t - (from - card)) / card, i)
      else drawFilm(ctx, t, Math.round(t * FPS))
      if ((i - first) % every === 0) thumbs.push({ t, bitmap: await createImageBitmap(canvas, { resizeWidth: TW, resizeHeight: TH, resizeQuality: 'high' }) })
      if (resized) {
        resized.ctx.imageSmoothingQuality = 'high'
        resized.ctx.drawImage(canvas, 0, 0, OW, OH)
        await enc.add(resized.canvas)
      } else await enc.add(canvas)
      if (small && encLight) {
        small.ctx.imageSmoothingQuality = 'high'
        small.ctx.drawImage(canvas, 0, 0, LW, LH)
        await encLight.add(small.canvas)
      }
      if ((i - first) % 60 === 0) vt.log({ step: 'vídeo', frame: i - first, of: last - first, s: +((performance.now() - t0) / 1000).toFixed(1) })
    }
    const mp4 = muxMp4({ video: await enc.finish(), audio })
    const path = await vt.write(`${job.name}.mp4`, mp4)
    let lightMb = 0
    if (encLight) {
      const lightMp4 = muxMp4({ video: await encLight.finish(), audio: audioLight })
      await vt.write(`${job.name}-ligero.mp4`, lightMp4)
      lightMb = +(lightMp4.length / 1048576).toFixed(1)
    }
    // hoja de contactos: miniaturas pequeñas (el grano se promedia al reducir) para que el PNG pese poco
    const cols = 8
    const rows = Math.ceil(thumbs.length / cols)
    const sh = sheet(cols * (TW + 8) + 8, rows * (TH + 30) + 8)
    sh.ctx.fillStyle = '#12100e'
    sh.ctx.fillRect(0, 0, sh.canvas.width, sh.canvas.height)
    sh.ctx.fillStyle = '#b5ad9e'
    sh.ctx.font = '13px ui-monospace, Menlo, monospace'
    thumbs.forEach((th, k) => {
      const x = 8 + (k % cols) * (TW + 8)
      const y = 8 + Math.floor(k / cols) * (TH + 30)
      sh.ctx.drawImage(th.bitmap, x, y)
      sh.ctx.fillText(`${th.t.toFixed(1)} s`, x + 1, y + TH + 17)
    })
    await vt.write(`${job.name}-contactos.png`, await blob(sh.canvas))
    vt.done({ path, seconds: +(to - from).toFixed(2), frames: last - first, mb: +(mp4.length / 1048576).toFixed(1), lightMb, renderS: +((performance.now() - t0) / 1000).toFixed(1) })
  } catch (e) {
    vt.done({ error: String((e as Error).stack ?? e) })
  }
}
