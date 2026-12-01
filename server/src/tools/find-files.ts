import { spawn } from 'node:child_process'
import { statSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'
import { defineTool, num, obj, str, ToolError, type ToolContext } from './types.ts'
import { agentWorkDir, protectedPaths, realPath, within, workRoot } from './seatbelt.ts'
import { fileExt } from '../services/attachments.ts'
import { convertedPicture, mediaByExt } from '../services/shared-media.ts'
import { photosLibrary, PHOTOS_PREFIX, PHOTOS_VIDEO, type PhotoItem } from './photos.ts'
import { say } from '../i18n/index.ts'

/*
 * Her files, found with Spotlight (mdfind) by words, kind and how recent: to show her one in the chat (show_chart,
 * `files`) or hand it on. Read only, over her home folder, and never what tools/browser.ts agentFile would refuse
 * (Faro's data, keys, mail, browsers, another agent's work), nor her Library (but iCloud Drive), hidden folders or a
 * project's downloaded packages. Photos and videos are also looked for in her Photos library (tools/photos.ts), where
 * her iPhone's go and Spotlight does not reach; they come named «fotos:…», which show_chart takes as a path.
 * A file's name can be chosen by someone else (a download): what this returns is outside content.
 */

export type FileKind = 'video' | 'photo' | 'audio' | 'document' | 'any'

/**
 * The content types of each kind, as Spotlight files them: the ones Faro can show her or hand on, by name. Not the
 * broad families (public.movie, public.text): the Mac files TypeScript as a kind of movie and every script as text, so
 * a folder of code would drown her videos and documents (and make Spotlight take half a minute).
 */
const TYPES: Record<Exclude<FileKind, 'any'>, string[]> = {
  video: ['public.mpeg-4', 'com.apple.quicktime-movie', 'com.apple.m4v-video', 'org.webmproject.webm'],
  photo: ['public.jpeg', 'public.png', 'public.heic', 'public.heif', 'com.compuserve.gif', 'org.webmproject.webp', 'public.tiff', 'com.microsoft.bmp'],
  audio: ['public.mp3', 'public.mpeg-4-audio', 'com.apple.m4a-audio', 'com.microsoft.waveform-audio', 'public.aac-audio'],
  document: [
    'com.adobe.pdf',
    'org.openxmlformats.wordprocessingml.document',
    'org.openxmlformats.spreadsheetml.sheet',
    'org.openxmlformats.presentationml.presentation',
    'com.microsoft.word.doc',
    'com.microsoft.excel.xls',
    'com.apple.iwork.pages.sffpages',
    'com.apple.iwork.numbers.sffnumbers',
    'com.apple.iwork.keynote.sffkey',
    'org.oasis-open.opendocument.text',
    'public.rtf',
    'public.comma-separated-values-text',
  ],
}
/** Plain text is also what a project's license and notes are, without an extension: only what is named .txt. */
const TEXT = '(kMDItemContentType == "public.plain-text" && kMDItemFSName == "*.txt"c)'
const KIND_WORDS: Record<string, string> = { video: 'video', photo: 'foto', audio: 'audio', document: 'documento' }

/**
 * Words that say nothing of which file it is: little words of a sentence («el video de la playa») and the names of a
 * kind, which a video's name or text rarely holds (the kind is asked by its type). A kind named in them is the kind
 * looked for when none was given.
 */
const LITTLE = new Set(
  'el la los las lo un una unos unas de del al a en con por para y o e que mi mis tu tus su sus este esta estos estas ese esa aquel aquella archivo archivos the an of in on at to for with and or my your her his this that these those file files'.split(' '),
)
const KIND_NAMES: Record<string, Exclude<FileKind, 'any'>> = Object.fromEntries([
  ...'video videos vídeo vídeos película películas movie movies'.split(' ').map((w) => [w, 'video'] as const),
  ...'foto fotos fotografía fotografías imagen imágenes photo photos picture pictures image images'.split(' ').map((w) => [w, 'photo'] as const),
  ...'audio audios sonido sonidos grabación grabaciones canción canciones recording song'.split(' ').map((w) => [w, 'audio'] as const),
  ...'documento documentos document documents'.split(' ').map((w) => [w, 'document'] as const),
])

/** The words worth looking for in what she asked, and the kind it names, if it names one. */
export function searchWords(query: string): { words: string[]; kind?: Exclude<FileKind, 'any'> } {
  const all = String(query ?? '').normalize('NFC').split(/\s+/).map(plain).filter(Boolean)
  const named = all.map((w) => KIND_NAMES[w.toLowerCase()]).find(Boolean)
  const words = all.filter((w) => !LITTLE.has(w.toLowerCase()) && !KIND_NAMES[w.toLowerCase()]).slice(0, 8)
  return { words, ...(named ? { kind: named } : {}) }
}

/**
 * Results shown at most, and paths read from Spotlight before the rest are let go. Spotlight does not sort, so all it
 * gives (up to READ_MAX: a few seconds, even for every photo of a home) is looked at to keep the newest.
 */
const SHOWN = 20
const READ_MAX = 50_000

/** One word as Spotlight takes it inside quotes: nothing that would end the string or turn it into a pattern. */
const plain = (w: string) => w.replace(/["\\*?]/g, '').trim()

/**
 * The Spotlight query for the words worth looking for (searchWords: each in the name, the title or the text; all of
 * them, or with `anyWord` any one), a kind and the last `days`. Without a kind, the kinds Faro can show her (never a
 * folder of code, which the Mac files as movies and text). Undefined when it would ask for nothing.
 */
export function spotlightQuery(query: string, kind: FileKind, days?: number, anyWord = false): string | undefined {
  const parts: string[] = []
  const clauses = searchWords(query).words.map((w) => `(kMDItemFSName == "*${w}*"cd || kMDItemTitle == "*${w}*"cd || kMDItemKeywords == "*${w}*"cd || kMDItemTextContent == "${w}*"cdw)`)
  if (clauses.length) parts.push(anyWord && clauses.length > 1 ? `(${clauses.join(' || ')})` : clauses.join(' && '))
  if (days && days > 0) parts.push(`(kMDItemFSContentChangeDate >= $time.today(-${Math.ceil(days)}) || kMDItemContentCreationDate >= $time.today(-${Math.ceil(days)}))`)
  if (kind === 'any' && !parts.length) return undefined
  const types = kind === 'any' ? Object.values(TYPES).flat() : TYPES[kind]
  parts.push(`(${[...types.map((t) => `kMDItemContentType == "${t}"`), ...(kind === 'document' || kind === 'any' ? [TEXT] : [])].join(' || ')})`)
  return parts.join(' && ')
}

/** Runs mdfind over `home` and gives the paths it prints (NUL-separated), at most READ_MAX of them. */
function mdfind(home: string, query: string, signal: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/mdfind', ['-0', '-onlyin', home, query], { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'], signal })
    const timer = setTimeout(() => child.kill(), 20_000)
    let text = ''
    let paths: string[] = []
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      text += chunk
      const done = text.split('\0')
      text = done.pop() ?? ''
      paths.push(...done.filter(Boolean))
      if (paths.length >= READ_MAX) {
        paths = paths.slice(0, READ_MAX)
        child.kill()
      }
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code && !paths.length && !child.killed) reject(new Error(`mdfind ${code}`))
      else resolve(paths)
    })
  })
}

/** How Spotlight is asked, and whose home it is; a test puts its own in their place. */
export const spotlight = { run: mdfind, home: homedir }

/** «video», «photo»…: what a file is, by its extension, in the words the result uses. */
function kindOf(path: string): string {
  const ext = fileExt(path)
  const media = mediaByExt(ext)
  if (media) return KIND_WORDS[media.kind]!
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) || convertedPicture(ext)) return KIND_WORDS.photo!
  return ext ? `${KIND_WORDS.document} ${ext.toUpperCase()}` : 'archivo'
}

const sizeWords = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`)

/** One line of what was found, and when it is from (to put the newest first). */
interface Found {
  line: string
  at: number
}

/** Her files that Spotlight finds, newest first, without the folders an agent never hands on; at most READ_MAX looked at. */
async function inHome(ctx: ToolContext, query: string, kind: FileKind, days: number | undefined): Promise<{ found: Found[]; more: boolean }> {
  const home = realPath(spotlight.home())
  const own = realPath(agentWorkDir(ctx.agent.id))
  const closed = protectedPaths(ctx.app.options.dataDir, home, [workRoot()])
  const ask = async (anyWord: boolean) => {
    const q = spotlightQuery(query, kind, days, anyWord)
    return q ? spotlight.run(home, q, ctx.signal) : []
  }
  let paths: string[]
  try {
    paths = await ask(false)
    // Nothing has every word: any of them, the newest first all the same.
    if (!paths.length && searchWords(query).words.length > 1) paths = await ask(true)
  } catch (e) {
    if (ctx.signal.aborted) throw e
    throw new ToolError('Spotlight no respondió. Prueba otra vez en un momento.')
  }
  const more = paths.length >= READ_MAX
  const given = spotlight.home()
  /** Hidden folders, her Library (but iCloud Drive) and the packages a project downloads (node_modules): not hers to look through. */
  const aside = (inside: string) => {
    const parts = inside.split(sep)
    return parts[0] === '..' || isAbsolute(inside) || parts.some((p) => p.startsWith('.') || p === 'node_modules') || (parts[0] === 'Library' && parts[1] !== 'Mobile Documents')
  }
  // The newest SHOWN, kept in order as they are found: thousands of paths are looked at, few are kept.
  const found: { path: string; size: number; at: number }[] = []
  for (const raw of paths) {
    // Left out first by the path Spotlight gave, before anything is asked of the disk…
    const base = [home, given].find((h) => raw.startsWith(h + sep))
    if (base && aside(relative(base, raw))) continue
    // …and then by where it really is, as agentFile would judge it.
    const path = realPath(raw)
    if (!within(path, home) || aside(relative(home, path))) continue
    if (closed.some((c) => within(path, c)) && !within(path, own)) continue
    let st: Stats
    try {
      st = statSync(path)
    } catch {
      continue
    }
    if (!st.isFile() || (found.length >= SHOWN && st.mtimeMs <= found.at(-1)!.at)) continue
    found.splice(found.findIndex((f) => f.at < st.mtimeMs) >>> 0, 0, { path, size: st.size, at: st.mtimeMs })
    if (found.length > SHOWN) found.pop()
  }
  return { found: found.map((f) => ({ line: `~/${relative(home, f.path)} · ${kindOf(f.path)} · ${sizeWords(f.size)} · ${new Date(f.at).toISOString().slice(0, 10)}`, at: f.at })), more }
}

/** A title of hers as it goes in a line: on one line, without the marks that quote it, short. */
const titleWords = (s: string) => s.replace(/[«»\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)

/** Photos and videos of her Photos library (tools/photos.ts), as lines named «fotos:…»; why not, as a note. */
async function inPhotos(ctx: ToolContext, query: string, kind: 'video' | 'photo' | 'any', days: number | undefined): Promise<{ found: Found[]; note?: string }> {
  let items: PhotoItem[]
  try {
    items = await photosLibrary.search(searchWords(query).words.join(' '), { kind, days }, ctx.signal)
  } catch (e) {
    if (ctx.signal.aborted) throw e
    return { found: [], note: `(Fotos: ${e instanceof ToolError ? e.message : 'no respondió.'})` }
  }
  const found = items.flatMap((p): Found[] => {
    const video = PHOTOS_VIDEO.test(p.filename)
    const at = Date.parse(p.date)
    if ((kind === 'video' && !video) || (kind === 'photo' && video) || !Number.isFinite(at)) return []
    const title = titleWords(String(p.title ?? ''))
    const line = [`${PHOTOS_PREFIX}${p.id}`, KIND_WORDS[video ? 'video' : 'photo'], ...(p.size > 0 ? [sizeWords(p.size)] : []), new Date(at).toISOString().slice(0, 10), ...(title ? [`«${title}»`] : [])].join(' · ')
    return [{ line, at }]
  })
  return { found }
}

/**
 * Her files that Spotlight finds and, for photos and videos, those of her Photos library, newest first and at most
 * SHOWN, one line each; and what to add (that there are more, why Photos could not be asked).
 */
export async function findFiles(ctx: ToolContext, a: { query?: string; kind?: string; days?: number }): Promise<{ lines: string[]; notes: string[] }> {
  const query = String(a.query ?? '')
  const kind: FileKind = (['video', 'photo', 'audio', 'document'] as const).find((k) => k === a.kind) ?? searchWords(query).kind ?? 'any'
  const days = Number(a.days) > 0 ? Math.min(Number(a.days), 3650) : undefined
  const words = searchWords(query).words
  if (!spotlightQuery(query, kind, days)) throw new ToolError('Dime qué buscar: unas palabras, un tipo (video, photo, audio, document) o unos días.')
  // Photos keeps photos and videos: asked for words, or for a kind of the last days (a month, without days).
  const photos = (kind === 'video' || kind === 'photo' || kind === 'any') && (words.length || kind !== 'any') ? inPhotos(ctx, query, kind, days ?? (words.length ? undefined : 30)) : undefined
  const [home, library] = await Promise.all([inHome(ctx, query, kind, days), photos ?? Promise.resolve(undefined)])
  const lines = [...home.found, ...(library?.found ?? [])]
    .sort((x, y) => y.at - x.at)
    .slice(0, SHOWN)
    .map((f) => f.line)
  const notes: string[] = []
  // Past READ_MAX these are the newest of the ones read, not of all.
  if (home.more && lines.length) notes.push(`(Hay muchos más: estos son los más nuevos de los ${READ_MAX} primeros. Afina con palabras o con days.)`)
  if (library?.note) notes.push(library.note)
  return { lines, notes }
}

const macFindFiles = defineTool<{ query?: string; kind?: string; days?: number }>({
  name: 'mac_find_files',
  group: 'mac',
  description: 'Busca archivos suyos en la Mac (Spotlight y su fototeca de Fotos) por palabras, tipo y días; los más nuevos primero.',
  parameters: obj({
    query: str('Palabras'),
    kind: str('Tipo', { enum: ['video', 'photo', 'audio', 'document', 'any'] }),
    days: num('Últimos N días'),
  }),
  describe: (a) => ({ tool: 'mac_find_files', category: 'mac', tier: 0, title: a.query ? say('macTools.buscarArchivosQuery', { query: String(a.query).slice(0, 80) }) : say('macTools.buscarArchivos'), details: {} }),
  async run(a, ctx) {
    const { lines, notes } = await findFiles(ctx, a)
    if (!lines.length) return { content: ['No encontré archivos así (Spotlight solo ve lo que tiene indexado).', ...notes].join('\n'), tainted: true }
    const show = ctx.agent.tools.includes('visuals') ? '\nPara enseñarle uno en el chat (los videos y audios se reproducen ahí): show_chart con {"type":"files","items":[{"path":"…"}]}.' : ''
    return { content: `${[...lines, ...notes].join('\n')}${show}`, tainted: true }
  },
})

export const findFilesTools = [macFindFiles]
