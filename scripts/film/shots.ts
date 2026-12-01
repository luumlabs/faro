// Las capturas REALES de la app que salen en el corto y en el README, con datos inventados (demo/server.ts) y un
// modelo con guion (demo/model.mjs). Todo en ventanas OCULTAS de Electron: nada aparece en pantalla ni suena.
//   node scripts/film/shots.ts --lang es        → scripts/film/work/assets/es/*.png + meta.json   (para el corto)
//   node scripts/film/shots.ts --lang en        → scripts/film/work/assets/en/…
//   …  --readme    la ventana de la Mac a 1280×800 (las del README) → work/assets/readme-<idioma>/
//                  (sin ella va a 1100×688: la misma app en una ventana más recogida, que en el corto se lee mejor)
//   …  --build     vuelve a construir la interfaz (work/ui) aunque ya exista
//   …  --only a,b  solo esos pasos (ver shots/capture.mjs: bitacora, ajustes, finanzas, vacio, vivo, grafica, regalo,
//                  macchat, archivos, pagar, encargo, iphone, sugiere, manana; con --readme también correo, modelo, oscuro)
// Levanta su propio Faro (puerto 47831), su modelo (47993) y el navegador de los agentes, y los apaga al acabar.
// La «Mac» del rodaje es una carpeta de work/.shots con lo que pinta el propio corto (render.ts --demo-media): una
// acuarela del Teide, guardada en HEIC como las fotos de un iPhone, y el haz del faro en vídeo.
// Empaqueta con rolldown (el que trae vite): esbuild recorre las carpetas de arriba y se queda colgado si listar una
// de ellas falla (puede pasar con las carpetas protegidas de macOS, como el Escritorio).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const WORK = join(HERE, 'work')
const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const opt = (name: string): string | null => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const lang = opt('--lang') === 'en' ? 'en' : 'es'
const readme = args.includes('--readme')
const PORT = 47831
const MODEL = 47993
const MAC_FILES = join(WORK, '.shots', `mac-${lang}`)
const MEDIA = join(WORK, 'assets', 'demo-media')
const env = { ...process.env, FILM_LANG: lang, FILM_WORK: WORK, FILM_MAC: MAC_FILES, FILM_MEDIA: MEDIA, FILM_PORT: String(PORT), PORT: String(PORT), MODEL_PORT: String(MODEL), PACE: opt('--pace') ?? '5000' }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const kids: ChildProcess[] = []
const run = (cmd: string, argv: string[], cwd: string, extra: Record<string, string> = {}, name = cmd): ChildProcess => {
  const child = spawn(cmd, argv, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
  const say = (b: Buffer) => process.stdout.write(b.toString().split('\n').filter(Boolean).map((l) => `[${name}] ${l}\n`).join(''))
  child.stdout!.on('data', say)
  child.stderr!.on('data', say)
  kids.push(child)
  return child
}
// Primero con buenas maneras (el Faro del rodaje borra al salir su carpeta temporal), y si no, a la fuerza.
const stop = () => kids.forEach((k) => { if (k.exitCode === null) k.kill('SIGTERM') })
const kill = () => kids.forEach((k) => { if (k.exitCode === null) k.kill('SIGKILL') })
process.on('exit', kill)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => process.exit(1))

mkdirSync(join(WORK, '.shots'), { recursive: true })
if (args.includes('--build') || !existsSync(join(WORK, 'ui', 'index.html'))) {
  await new Promise<void>((ok, fail) => run(join(ROOT, 'node_modules/.bin/vite'), ['build', '--outDir', join(WORK, 'ui'), '--emptyOutDir'], join(ROOT, 'ui'), {}, 'ui').on('exit', (c) => (c ? fail(new Error('vite build')) : ok())))
}
// La carpeta de la Mac del rodaje: lo que pinta el corto, con los nombres que dice el modelo (demo/model.mjs MEDIA).
if (!existsSync(join(MEDIA, 'teide.png')) || !existsSync(join(MEDIA, 'faro.mp4')) || !existsSync(join(MEDIA, 'anaga.png')) || !existsSync(join(MEDIA, 'paso-2-en.png'))) {
  await new Promise<void>((ok, fail) => run(process.execPath, [join(HERE, 'render.ts'), '--demo-media'], ROOT, {}, 'medios').on('exit', (c) => (c ? fail(new Error('render.ts --demo-media')) : ok())))
}
rmSync(MAC_FILES, { recursive: true, force: true })
mkdirSync(MAC_FILES, { recursive: true })
const named = lang === 'en' ? { photo: 'Teide at dawn.heic', video: 'Teide climb.mp4' } : { photo: 'Teide al amanecer.heic', video: 'Subida al Teide.mp4' }
execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', join(MEDIA, 'teide.png'), '--out', join(MAC_FILES, named.photo)], { stdio: 'ignore' })
copyFileSync(join(MEDIA, 'faro.mp4'), join(MAC_FILES, named.video))
copyFileSync(join(MEDIA, `paso-1-${lang}.png`), join(MAC_FILES, 'paso-1.png'))
copyFileSync(join(MEDIA, `paso-2-${lang}.png`), join(MAC_FILES, 'paso-2.png'))

await build({ input: join(HERE, 'shots/browser.ts'), platform: 'node', external: ['electron', /^node:/], output: { file: join(WORK, '.shots/browser.cjs'), format: 'cjs' }, logLevel: 'warn' })

const electron = require('electron') as unknown as string
run(process.execPath, [join(HERE, 'demo/model.mjs')], HERE, { PORT: String(MODEL) }, 'modelo')
run(process.execPath, [join(HERE, 'demo/server.ts')], join(ROOT, 'server'), {}, 'faro')
// el Faro del rodaje tarda unos segundos en sembrar la semana, el banco y el Cofre
for (let i = 0; i < 60; i++) {
  await sleep(500)
  const ok = await fetch(`http://127.0.0.1:${PORT}/api/today`, { headers: { authorization: 'Bearer devtoken' } }).then((r) => r.ok).catch(() => false)
  if (ok) break
}
await sleep(4000)
run(electron, [join(WORK, '.shots/browser.cjs')], WORK, {}, 'navegador')
await sleep(3000)
writeFileSync(join(WORK, '.shots/job.json'), JSON.stringify({ lang, readme, out: join(WORK, 'assets', readme ? `readme-${lang}` : lang), mac: readme ? { w: 1280, h: 800 } : { w: 1100, h: 688 }, ui: join(WORK, 'ui', 'index.html'), server: `http://127.0.0.1:${PORT}`, token: 'devtoken', strong: 'devstrong', pace: Number(env.PACE), only: opt('--only')?.split(',') ?? null, profile: join(WORK, '.shots', 'capture-profile') }))
const code = await new Promise<number>((ok) => run(electron, [join(HERE, 'shots/capture.mjs'), '--job', join(WORK, '.shots/job.json')], WORK, {}, 'capturas').on('exit', (c) => ok(c ?? 1)))
stop()
await sleep(1500)
kill()
process.exit(code)
