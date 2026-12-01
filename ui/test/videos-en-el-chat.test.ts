import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileCards } from '../src/components/chat/visual/read.ts'
import { clock, sizeParts } from '../src/components/chat/attach.ts'
import { readBlobIdle } from '../src/api/read-limit.ts'
import esChat from '../src/i18n/es/chat.ts'
import enChat from '../src/i18n/en/chat.ts'

/*
 * Videos and sounds Faro hands her in the chat (chat/Media.tsx VideoCard, SoundRow, VideoViewer): what of a card may
 * reach the screen, that they play right here from an address the Mac made for that one file, and that keeping one
 * is fetched with her token, with how much has come, and leaves by her hand.
 */

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('a video’s card keeps its picture and its length; a sound’s, its length; nothing else rides along', () => {
  const cards = fileCards([
    { name: 'playa.mov', mime: 'video/quicktime', size: 245_000_000, file: 'fil_vid001', poster: 'img_post01', duration: 83.4 },
    { name: 'nota.m4a', mime: 'audio/mp4', size: 1_200_000, file: 'fil_aud001', duration: 12 },
    { name: 'clip.webm', mime: 'video/webm', size: 10, file: 'fil_web001' },
    { name: 'cancion.mp3', mime: 'audio/mpeg', size: 10, file: 'fil_mp3001' },
    // A picture from elsewhere as a poster, a length that makes no sense, a type no player here should get.
    { name: 'raro.mp4', mime: 'video/mp4', size: 10, file: 'fil_vid002', poster: 'https://example.org/p.jpg', duration: -3 },
    { name: 'otro.avi', mime: 'video/x-msvideo', size: 10, file: 'fil_avi001', duration: 'mucho' },
    // A zip is never handed on (server/src/services/attachments.ts): an older card that says one is plain bytes.
    { name: 'lista.zip', mime: 'application/zip', size: 10, file: 'fil_zip001' },
    // A picture keeps no poster nor length.
    { name: 'foto.jpg', mime: 'image/jpeg', size: 10, image: 'img_foto01', poster: 'img_post01', duration: 4 },
  ])
  assert.deepEqual(cards, [
    { name: 'playa.mov', mime: 'video/quicktime', size: 245_000_000, file: 'fil_vid001', poster: 'img_post01', duration: 83.4 },
    { name: 'nota.m4a', mime: 'audio/mp4', size: 1_200_000, file: 'fil_aud001', duration: 12 },
    { name: 'clip.webm', mime: 'video/webm', size: 10, file: 'fil_web001' },
    { name: 'cancion.mp3', mime: 'audio/mpeg', size: 10, file: 'fil_mp3001' },
    { name: 'raro.mp4', mime: 'video/mp4', size: 10, file: 'fil_vid002' },
    { name: 'otro.avi', mime: 'application/octet-stream', size: 10, file: 'fil_avi001' },
    { name: 'lista.zip', mime: 'application/octet-stream', size: 10, file: 'fil_zip001' },
    { name: 'foto.jpg', mime: 'image/jpeg', size: 10, image: 'img_foto01' },
  ])
})

test('a length reads as a player says it, and a big video’s size in GB', () => {
  assert.equal(clock(0), '0:00')
  assert.equal(clock(42.9), '0:42')
  assert.equal(clock(725), '12:05')
  assert.equal(clock(3789), '1:03:09')
  assert.equal(clock(Number.NaN), '0:00')
  assert.equal(clock(-5), '0:00')
  assert.deepEqual(sizeParts(1_000_000_000), { unit: 'gb', n: 1 })
})

test('a video plays here, inline, from the address the Mac made for it; a sound with its own player; nothing becomes a page', () => {
  const media = read('src/chat/Media.tsx')
  // The system's own player, inline, loading only what it needs to show its length and first frame.
  assert.match(media, /<video\s+ref=\{video\}\s+src=\{player\.url\}\s+poster=\{poster\.url\}\s+controls\s+playsInline\s+preload="metadata"/)
  assert.match(media, /<audio\s+ref=\{audio\}\s+src=\{player\.url\}\s+preload="metadata"/)
  // Large, over the conversation, from the same address and where it was.
  assert.match(media, /usePlayer\(video, item\.file, url, \{ at: from\.at, playing: true \}\)/)
  // The only address a player gets is the one the Mac made (api/client.ts mediaLink): none is built here.
  assert.match(media, /client\.mediaLink\(fileId\)\.then\(/)
  assert.doesNotMatch(media, /[?&]mt=/)
  // An address that stopped working is asked for again, and the player goes on from where it was; three in a minute is a failure.
  assert.match(media, /if \(tries\.current\.length >= 3\) return setLink/)
  assert.match(media, /resume\.current = \{ at: media\.currentTime, playing: !media\.paused \}/)
  assert.match(media, /if \(r\.at > 0\) media\.currentTime = r\.at/)
  assert.doesNotMatch(media, /<iframe|<embed|<object|window\.open|location\.(href|assign)|dangerouslySetInnerHTML/)
  // A video or a sound is kept like a document: fetched with her token, with how much has come, then shared or saved.
  assert.match(media, /item\.file && item\.mime\.startsWith\('video\/'\) \? \(\s*<VideoCard/)
  assert.match(media, /item\.file && item\.mime\.startsWith\('audio\/'\) \? \(\s*<SoundRow/)
  assert.match(media, /if \(state === 'busy' && part !== undefined\) return t\('chat\.descargando', \{ n: part \}\)/)
})

test('the address comes from the Mac with her token and is only ever one of that file; a download says how much has come', () => {
  const client = read('src/api/client.ts')
  assert.match(client, /const link = await this\.get<\{ path: string \}>\(`\/api\/files\/\$\{encodeURIComponent\(fileId\)\}\/link`\)/)
  assert.match(client, /if \(typeof link\?\.path !== 'string' \|\| !link\.path\.startsWith\(`\/api\/files\/\$\{fileId\}\?`\)\) throw/)
  assert.match(client, /return this\.url\(link\.path\)/)
  assert.match(client, /fetch\(await this\.url\(path\), \{ headers: \{ authorization: `Bearer \$\{this\.conn\.token\}` \}, cache: 'no-store', signal: stop\.signal \}\)/)
  // The window may play from the Mac's server (and only load, never run, from there); never from another site.
  const page = read('index.html')
  assert.match(page, /media-src 'self' blob: mediastream: http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*"/)
  assert.match(page, /script-src 'self';/)
})

test('a download hears how much has come, to the end, and the bytes pass through as they are', async () => {
  const parts: number[] = []
  const chunks = [new Uint8Array(400), new Uint8Array(600), new Uint8Array(1000)]
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      controller.close()
    },
  })
  const blob = await readBlobIdle(new Response(body, { headers: { 'content-length': '2000', 'content-type': 'video/mp4' } }), 5000, () => assert.fail('it never stalled'), (p) => parts.push(p))
  assert.deepEqual(parts, [0.2, 0.5, 1])
  assert.equal(blob.size, 2000)
  assert.equal(blob.type, 'video/mp4')
})

test('on the iPhone and the iPad a file is kept by the system itself: downloaded straight to a file, then the share sheet on that file', () => {
  const media = read('src/chat/Media.tsx')
  // Not through the page: navigator.share reads a whole video into the web view's memory, twice, which a long one
  // does not survive; and its ~5 s window after a tap is long gone by the time a big file is here.
  assert.match(media, /if \(nativeKeep\(\)\) \{/)
  assert.match(media, /keepNatively\(path, name, \(p\) => setPart\(Math\.floor\(p \* 100\)\)\)/)
  const keep = read('src/api/keep-file.ts')
  assert.match(keep, /registerPlugin<FaroFilesPlugin>\('FaroFiles'\)/)
  assert.match(keep, /Capacitor\.isPluginAvailable\('FaroFiles'\)/)
  assert.match(keep, /await FaroFiles\.share\(\{ id, url, authorization, name \}\)/)
  assert.match(read('src/api/client.ts'), /async fileRequest\(path: string\): Promise<\{ url: string; authorization: string \}>/)
  const swift = read('../mobile/ios/App/App/FaroFiles.swift')
  assert.match(swift, /session\.downloadTask\(with: request\)/)
  assert.match(swift, /UIActivityViewController\(activityItems: \[file\], applicationActivities: nil\)/)
  assert.match(swift, /guard status == 200 else/)
  assert.doesNotMatch(swift, /Data\(contentsOf|\.data\(for:|dataTask/, 'never the whole file in memory')
  assert.doesNotMatch(swift, /print\(|NSLog|os_log|Logger/, 'nothing it carries is logged')
  assert.match(read('../mobile/ios/App/App/AppDelegate.swift'), /bridge\?\.registerPluginInstance\(FaroFilesPlugin\(\)\)/)
  const project = read('../mobile/ios/App/App.xcodeproj/project.pbxproj')
  assert.equal(project.split('\n').filter((line) => line.includes('FaroFiles.swift')).length, 4, 'in the App target: its reference, its group, its build file and its build phase')
})

test('under a video, one line as a file’s row has it: its name, length and size on the left; «Verlo en grande» and «Guardar» on the right', () => {
  const media = read('src/chat/Media.tsx')
  const card = media.slice(media.indexOf('function VideoCard('), media.indexOf('function VideoViewer('))
  assert.match(
    card,
    /<figcaption className="file-foot">\s*<span className="file-words">\s*<span className="file-name" title=\{item\.name\}>[\s\S]*?<span className="file-about">\{about\}<\/span>\s*<\/span>\s*<span className="file-acts">\s*<button type="button" className="round file-big" aria-label=\{t\('chat\.verEnGrande'\)\}[^>]*onClick=\{open\}>[\s\S]*?\{leaves && \(\s*<button type="button" className=\{`file-act\$\{state === 'busy' \? ' busy' : ''\}`\} onClick=\{keep\}>/,
  )
  // While it is kept, the line under its name says how much has come, as a row does.
  assert.match(card, /const about = keepingWords\(state, part, t\('chat\.archivoNoDisponible'\)\) \?\?/)
  assert.doesNotMatch(card, /name="film"/, 'no film drawn under the film itself')
  assert.match(read('src/styles/visual.css'), /\.file-foot \{\s*display: flex;\s*align-items: center;\s*gap: 12px;/)
  // A visual's title rule reaches its own caption only: the card's line inside it keeps its one row.
  const chat = read('src/styles/chat.css')
  assert.match(chat, /\.vis-chart > figcaption \{\s*display: grid;/)
  assert.doesNotMatch(chat, /\.vis-chart figcaption \{/)
})

test('the large video says how keeping it goes, as its card does: how much has come, and that a second tap shares it', () => {
  const media = read('src/chat/Media.tsx')
  assert.match(media, /<VideoViewer item=\{item\} url=\{player\.url\} from=\{large\} leaves=\{leaves\} shares=\{shares\} keeping=\{\{ state, part, keep \}\}/)
  assert.match(media, /className=\{`btn pv-send\$\{keeping\.state === 'busy' \? ' busy' : ''\}`\}/)
  assert.match(media, /\{keepingWords\(keeping\.state, keeping\.part, t\('chat\.archivoNoDisponible'\)\) \?\? t\(shares \? 'chat\.compartirImagen' : 'chat\.guardarImagen'\)\}/)
})

test('back in front, a player never asks the iPhone’s old port: going away lets its address go, and coming back asks for a new one', () => {
  const media = read('src/chat/Media.tsx')
  assert.match(media, /document\.addEventListener\('visibilitychange', moved\)/)
  assert.match(media, /if \(document\.visibilityState === 'hidden'\) \{/)
  assert.match(media, /setLink\(\(l\) => \(l\.url \? \{ failed: false, stale: true \} : l\)\)/)
  assert.match(media, /if \(\(link\.failed \|\| link\.stale\) && online\) setAgain/)
})

test('the new words exist in both languages', () => {
  for (const c of [esChat, enChat] as Record<string, unknown>[]) {
    for (const k of ['reproducir', 'pausar', 'porDondeVa', 'verEnGrande', 'videoNoDisponible', 'audioNoDisponible', 'descargando', 'tamanoGb']) assert.equal(typeof c[k], 'string', k)
  }
  assert.match(String((esChat as Record<string, unknown>).descargando), /\{n\}/)
  assert.match(String((enChat as Record<string, unknown>).descargando), /\{n\}/)
})
