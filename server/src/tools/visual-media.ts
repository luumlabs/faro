import { articleDates } from '../../../shared/article-dates.ts'
import { offerDeadline } from '../../../shared/product-offer.ts'
import { execFile } from 'node:child_process'
import { closeSync, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, type Stats } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ImagePart } from '../providers/types.ts'
import type { ToolGroup } from '../agents/agents.ts'
import { ToolError, type ToolContext } from './types.ts'
import { OPEN_NO_LINKS } from '../util.ts'
import { agentFile, pagePicture } from './browser.ts'
import { windowPicture } from './computer.ts'
import { checkOutboundUrl, rememberShown, siteOf } from './provenance.ts'
import { agentWorkDir, closedList, faroClosed, protectedPaths, realPath, within, workRoot } from './seatbelt.ts'
import { LINK_REF_MAX, LOCAL_IMAGE_PREFIX, linkCardsOf, SCREEN, SCREEN_BROWSER, SCREEN_MAC, webAddress, type Chart, type FactsChart, type FileCard, type FilesChart, type GalleryChart, type LinkCard, type LinksChart, type Slide, type VisualPayload } from './visual-schema.ts'
import { fileExt, safeFileName, sharedDocumentMime, SHARED_MAX_BYTES, SHARED_MEDIA_MAX_BYTES } from '../services/attachments.ts'
import { cleanImage, IMAGE_MAX_BYTES, IMAGE_MAX_PIXELS, rasterKind, siteName, type Preview, type Raster } from '../services/link-preview.ts'
import { convertedPicture, headOf, mediaByExt, mediaDuration } from '../services/shared-media.ts'
import { pictureAsJpeg, type Convert } from '../services/picture-fit.ts'
import { photoId, photosLibrary, PHOTOS_PREFIX } from './photos.ts'
import { docText, quoteIn } from '../services/article.ts'

/*
 * What a visual names without holding it is brought here, after the visual was read and before it is shown: a
 * link's page and a picture given by its address (fetched), what the agent has in front of it («screen»: pictured
 * now) and a file of its own (read). What reaches the app is only ids of pictures and files kept with the
 * conversation's own (served by Faro, with her token) and plain words: her phone asks no third party for anything.
 *
 * For an address the same rules as web_fetch apply: an agent without the web reaches nothing; after outside
 * content, only an address that came from outside as it is (tools/provenance.ts) — one the agent put together is
 * not fetched and not shown as a card. A page's words go to her, never back to the model: the lines returned here
 * only count.
 *
 * «screen» is the picture browser_screenshot or mac_screenshot would take, by their own code and under their own
 * rules: none of a password manager, none of a page or a window that holds what the Cofre or she wrote. It goes to
 * her, not to the model.
 *
 * A file is one the agent could already hand to a page (tools/browser.ts agentFile: its work folder, or hers
 * outside Faro's data and the secret folders) or an item of her Photos library (tools/photos.ts, exported first), of
 * a kind and a size her apps can take, checked by its bytes:
 *   - a document (the kinds she attaches herself, slides, Apple's documents; never a zip), kept as it is;
 *   - a video or a sound (services/shared-media.ts), kept as it is and served with its type so it plays in her chat,
 *     a video with its length and a picture of it (Quick Look) on its card;
 *   - a picture, rebuilt as one fetched from the web is (services/link-preview.ts cleanImage): an iPhone's HEIC, a
 *     TIFF, a BMP or one too big for her phone is first made a JPEG by the Mac (services/picture-fit.ts).
 * A file is read from the one opened and checked (never through a link put there since), copied a piece at a time,
 * and what was copied is checked again: the bytes she gets are the bytes that were looked at.
 *
 * A card also says what its page is, who wrote it and when, and whether Faro's reader can open it (services/article.ts,
 * read off the server's thread). A sentence the agent quotes from the page is shown only when it is in the page word
 * for word; when it is not, or the page could not be read, the agent is told so in a line. Once everything is in
 * place, each card gets its number in the visual (`ref`): how her reader and what she points to name it.
 */

const PICTURES: Record<string, Raster['mime']> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

/** The agent has this group of tools now: its own, not switched off by her, inside this run's capability. */
function has(ctx: ToolContext, group: ToolGroup): boolean {
  const off = ctx.app.db.setting<string[]>('capabilities.disabled', [])
  return ctx.agent.tools.includes(group) && !off.includes(group) && (!ctx.cap || ctx.cap.includes(group))
}

type ScreenTarget = 'auto' | 'browser' | 'mac'

const screenTargetOf = (ref: string): ScreenTarget | undefined => (ref === SCREEN ? 'auto' : ref === SCREEN_BROWSER ? 'browser' : ref === SCREEN_MAC ? 'mac' : undefined)

/**
 * What the agent has in front of it in this conversation, pictured now: the page of its browser (`screen:browser`),
 * the window of the app it is using on the Mac (`screen:mac`), or whichever its last step there was in (`screen`).
 */
async function screenPicture(ctx: ToolContext, target: ScreenTarget = 'auto'): Promise<ImagePart> {
  const msgs = ctx.app.conversations.messages(ctx.conversationId, { includeHidden: true })
  if (target === 'browser') {
    const used = msgs.some((m) => m.role === 'tool' && /^browser_/.test(m.toolName ?? ''))
    if (!used || !has(ctx, 'browser')) throw new ToolError('No tienes ninguna página abierta en el navegador en esta conversación.')
    return pagePicture(ctx)
  }
  if (target === 'mac') {
    const used = msgs.some((m) => m.role === 'tool' && /^mac_/.test(m.toolName ?? '') && m.toolName !== 'mac_find_files')
    if (!used || !has(ctx, 'mac')) throw new ToolError('No tienes ninguna app de la Mac abierta en esta conversación.')
    return windowPicture(ctx)
  }
  // Finding her files (mac_find_files) opens nothing on the screen.
  const last = msgs.findLast((m) => m.role === 'tool' && /^(browser|mac)_/.test(m.toolName ?? '') && m.toolName !== 'mac_find_files')?.toolName
  if (!last || !has(ctx, last.startsWith('browser_') ? 'browser' : 'mac')) throw new ToolError('No tienes ninguna página ni app abierta en esta conversación.')
  return last.startsWith('browser_') ? pagePicture(ctx) : windowPicture(ctx)
}

/** «20 MB», «1 GB»: a limit as the model says it to her. */
const limitWords = (bytes: number) => (bytes >= 1_000_000_000 ? `${bytes / 1_000_000_000} GB` : `${bytes / 1_000_000} MB`)

/** The most of a picture read to make one her apps show: a scanner's TIFF can be big; an iPhone's HEIC is a few MB. */
const PICTURE_READ_MAX = 80_000_000

/** Runs `qlmanage -t` on a file: Quick Look's picture of it, as a PNG of at most `side` px, written into `out`. */
const quickLook = (input: string, out: string, side: number) =>
  new Promise<void>((resolve, reject) =>
    execFile('/usr/bin/qlmanage', ['-t', '-s', String(side), '-o', out, input], { timeout: 20_000, env: { PATH: '/usr/bin:/bin' } }, (error) => (error ? reject(error) : resolve())),
  )

/** The Mac's own tools these cards are made with; a test puts its own in their place. */
export const macMedia: { convert?: Convert; quickLook: (input: string, out: string, side: number) => Promise<void> } = { quickLook }

/**
 * A picture of a video for its card, by Quick Look, or undefined (it could not: the card goes without one). Quick
 * Look is given a second name of the kept copy, with the video's extension, in a folder of its own beside it (it
 * needs the extension to know the kind; a link to it, it does not follow). That name must be the copy as it was kept
 * (`kept`, from its open descriptor): never something put in its place since.
 */
async function poster(path: string, ext: string, kept: Stats): Promise<Raster | undefined> {
  if (process.platform !== 'darwin' && macMedia.quickLook === quickLook) return undefined
  let dir: string | undefined
  try {
    dir = mkdtempSync(join(dirname(path), '.cartel-'))
    const video = join(dir, `video.${ext}`)
    linkSync(path, video)
    const named = lstatSync(video)
    if (!named.isFile() || named.ino !== kept.ino || named.dev !== kept.dev) return undefined
    await macMedia.quickLook(video, dir, 960)
    const png = readFileSync(`${video}.png`)
    // As a JPEG when that is lighter (it is, for a frame of a film); else as Quick Look made it.
    return cleanImage((await pictureAsJpeg(png, (jpeg) => jpeg.length < png.length && !!cleanImage(jpeg), macMedia.convert, [undefined])) ?? png)
  } catch {
    return undefined
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * A file at a path already resolved and allowed, opened: a plain file with one name (never through a link put there
 * since, on the way or at its end — a folder swapped for a link into a closed one after the check opens nothing —
 * nor a second name of a file somewhere closed, nor a pipe), still the file that path names once it is open.
 * Undefined when it is not; the caller closes it.
 */
export function openPlain(path: string): { fd: number; size: number } | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, OPEN_NO_LINKS)
    const st = fstatSync(fd)
    const there = statSync(path)
    if (st.isFile() && st.nlink === 1 && there.ino === st.ino && there.dev === st.dev) return { fd, size: st.size }
  } catch {}
  if (fd !== undefined) closeSync(fd)
  return undefined
}

/** A picture of the Mac's as her apps show it, kept by `store`; a ToolError says why not. */
async function sharedPicture(ext: string, data: Buffer, said: string, store: (image: Raster) => string): Promise<Pick<FileCard, 'mime' | 'size' | 'image'>> {
  const fits = (jpeg: Buffer) => !!cleanImage(jpeg)
  let picture: Raster | undefined
  if (PICTURES[ext]) {
    // A whole picture of that kind is shown as it is; one too big for her phone, made smaller by the Mac.
    const whole = rasterKind(data) === PICTURES[ext].slice('image/'.length)
    picture = whole ? cleanImage(data) : undefined
    if (whole && !picture) {
      const smaller = await pictureAsJpeg(data, fits, macMedia.convert)
      picture = smaller && cleanImage(smaller)
    }
    if (!picture) throw new ToolError(`«${said}» no es una imagen entera de ese tipo, o es demasiado grande (más de ${IMAGE_MAX_BYTES / 1_000_000} MB).`)
  } else {
    if (!convertedPicture(ext, data.subarray(0, 64))) throw new ToolError(`«${said}» no es una foto de ese tipo: su contenido no es lo que dice su nombre.`)
    const jpeg = await pictureAsJpeg(data, fits, macMedia.convert)
    picture = jpeg && cleanImage(jpeg)
    if (!picture) throw new ToolError(`No pude convertir «${said}» en una foto que se vea en el chat.`)
  }
  return { mime: picture.mime, size: picture.data.length, image: store(picture) }
}

/**
 * A file the agent names — a path of the Mac, or an item of her Photos library («fotos:…») — kept with the
 * conversation's media and as its card says it; a ToolError says why not. A picture is kept by `store`, the one way
 * every picture of a visual is.
 */
async function shared(ctx: ToolContext, item: FileCard, store: (image: Raster) => string): Promise<FileCard> {
  const photo = photoId(item.path)
  if (photo) return fromPhotos(ctx, photo, item, store)
  const found = agentFile(ctx.agent.id, ctx.app.options.dataDir, item.path)
  if ('refused' in found) throw new ToolError(found.refused === 'missing' ? `No encuentro el archivo «${String(item.path).slice(0, 200)}».` : `«${basename(found.path)}» está en una carpeta privada (claves, correo, datos de Faro): de ahí no enseño nada.`)
  return handOn(ctx, item, found.path, store)
}

/**
 * An item of her Photos library (tools/photos.ts), exported by Photos as it renders it into a folder of Faro's own
 * inside media/, and handed on from there as any file of the Mac; nothing of the export stays.
 */
async function fromPhotos(ctx: ToolContext, id: string, item: FileCard, store: (image: Raster) => string): Promise<FileCard> {
  const folder = ctx.app.conversations.workFolder('.fotos-')
  try {
    await photosLibrary.export(id, folder, ctx.signal)
    const made = readdirSync(folder).filter((n) => !n.startsWith('.'))
    const file = made.find((n) => !!mediaByExt(fileExt(n)) || !!PICTURES[fileExt(n)] || convertedPicture(fileExt(n))) ?? made[0]
    if (!file) throw new ToolError(`Fotos no me dio «${PHOTOS_PREFIX}${id}»: puede que aún lo esté bajando de iCloud. Vuelve a intentarlo en un momento.`)
    return await handOn(ctx, item, join(folder, file), store)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** A file at a path resolved and allowed, kept with the conversation's media and as its card says it (shared). */
async function handOn(ctx: ToolContext, item: FileCard, at: string, store: (image: Raster) => string): Promise<FileCard> {
  const said = basename(at)
  // Shown under the name the agent gave it, with the file's own extension: the name never says another kind.
  const ext = fileExt(at)
  const name = safeFileName(!item.name ? said : fileExt(item.name) === ext || !ext ? item.name : `${item.name}.${ext}`)
  const media = mediaByExt(ext)
  const picture = !!PICTURES[ext] || convertedPicture(ext)
  const max = media ? SHARED_MEDIA_MAX_BYTES : picture ? PICTURE_READ_MAX : SHARED_MAX_BYTES
  const open = openPlain(at)
  if (!open?.size) throw new ToolError(`No pude leer «${said}» (está vacío, o no es un archivo normal).`)
  try {
    if (open.size > max) throw new ToolError(`«${said}» pesa más de ${limitWords(max)}.`)
    if (picture) {
      const data = readBounded(open.fd, PICTURE_READ_MAX)
      if (!data) throw new ToolError(`«${said}» pesa más de ${limitWords(PICTURE_READ_MAX)} o cambió al leerlo.`)
      return { name, ...(await sharedPicture(ext, data, said, store)) }
    }
    const kindOf = (head: Buffer) => (media ? (media.is(head) ? media.mime : undefined) : sharedDocumentMime(at, head))
    const mime = kindOf(headOf(open.fd))
    if (!mime) {
      if (media) throw new ToolError(`«${said}» no es un ${media.kind} de ese tipo: su contenido no es lo que dice su nombre.`)
      throw new ToolError(`«${said}» no es un documento, una imagen, un video ni un audio que pueda enseñar (PDF, Word, Excel, PowerPoint, Keynote, texto, CSV, PNG, JPG, HEIC, MP4, MOV, MP3, M4A…), o su contenido no es lo que dice su nombre.`)
    }
    const kept = await ctx.app.conversations.keepShared(open.fd, max, media?.mime, ctx.signal)
    if (kept === 'heavy') throw new ToolError(`«${said}» pesa más de ${limitWords(max)}.`)
    const path = ctx.app.conversations.mediaPath(kept.id)!
    // What was copied is what is handed on: checked again, and read for its card, from the copy as it was kept (gone,
    // if «Borrar todo» took it meanwhile).
    const copy = ctx.app.conversations.openKept(kept.id)
    const card: FileCard = { name, mime, size: kept.size, file: kept.id }
    let refused: string | undefined
    try {
      if (!copy) refused = `No pude guardar «${said}» para enseñártelo: vuelve a intentarlo.`
      else if (kindOf(headOf(copy.fd)) !== mime) refused = `«${said}» cambió mientras lo copiaba: vuelve a intentarlo.`
      else if (media) {
        const seconds = mediaDuration(copy.fd, ext)
        if (seconds) card.duration = seconds
        if (media.kind === 'video') {
          const still = await poster(path, ext, fstatSync(copy.fd))
          if (still) card.poster = store(still)
        }
      }
    } finally {
      if (copy) closeSync(copy.fd)
    }
    if (refused) {
      ctx.app.conversations.dropKept(kept.id)
      throw new ToolError(refused)
    }
    // Her chat deleted or the run stopped while it was copied: nothing will ever show it, so nothing of it stays.
    try {
      ctx.signal.throwIfAborted()
      ctx.app.conversations.get(ctx.conversationId)
    } catch (e) {
      ctx.app.conversations.dropKept(kept.id)
      if (card.poster) ctx.app.conversations.dropKept(card.poster)
      throw e
    }
    return card
  } finally {
    closeSync(open.fd)
  }
}

/** Read at most `maxBytes` from an already-open file descriptor (prevents TOCTOU file growth past the cap). */
function readBounded(fd: number, maxBytes: number): Buffer | undefined {
  const chunks: Buffer[] = []
  let total = 0
  const buf = Buffer.allocUnsafe(65_536)
  while (true) {
    const n = readSync(fd, buf, 0, Math.min(buf.length, maxBytes - total + 1), null)
    if (n <= 0) break
    total += n
    if (total > maxBytes) return undefined
    chunks.push(Buffer.from(buf.subarray(0, n)))
  }
  return total > 0 ? Buffer.concat(chunks, total) : undefined
}

/** Match an input path (with zero `..` segments) against an allowed canonical root without resolving symlinks below it. */
function splitAllowedLocal(
  expanded: string,
  roots: { work: string; workReal: string; tmp: string; tmpReal: string; home: string; homeReal: string },
): { root: string; relSegs: string[]; inWork: boolean } | undefined {
  if (!isAbsolute(expanded)) {
    const relSegs = expanded.split(/[\\/]/).filter((s) => s && s !== '.')
    return relSegs.length ? { root: roots.workReal, relSegs, inWork: true } : undefined
  }
  const normalized = resolve(expanded)
  const candidates: { prefix: string; root: string; inWork: boolean }[] = [
    { prefix: roots.workReal, root: roots.workReal, inWork: true },
    { prefix: roots.work, root: roots.workReal, inWork: true },
    { prefix: roots.tmpReal, root: roots.tmpReal, inWork: false },
    { prefix: roots.tmp, root: roots.tmpReal, inWork: false },
    { prefix: roots.homeReal, root: roots.homeReal, inWork: false },
    { prefix: roots.home, root: roots.homeReal, inWork: false },
  ]
  for (const cand of candidates) {
    if (!within(normalized, cand.prefix)) continue
    const rel = relative(cand.prefix, normalized)
    const relSegs = rel ? rel.split(sep).filter((s) => s && s !== '.') : []
    if (!relSegs.length) return undefined
    return { root: cand.root, relSegs, inWork: cand.inWork }
  }
  return undefined
}

/** A path as the disk may spell it: another letter case or another Unicode form of the same name is the same name. */
const spelled = (path: string) => path.normalize('NFC').toLowerCase()

/**
 * A local macOS image for `show_image` / `gallery` / `show_slides`: strictly rejects `..`, intermediate and leaf
 * symlinks (via segment-by-segment `lstatSync` + `O_NOFOLLOW_ANY`), hardlinks (`nlink > 1`), dotfiles, the secret
 * folders (`HOME_SECRETS`, `CONNECTOR_SECRETS`, `faroClosed`, other agents' work dirs), `~/Library`, anything outside
 * home/tmp/work, image magic bytes, bounded fd reads, and `cleanImage`. Returns only its conversation `img_…` id
 * (never leaking any local path).
 *
 * After outside content (`ctx.tainted`) it is the same: the picture is kept for her and served to her with her token, and
 * never goes back to the model, so what a page asks for here reaches nobody; a rule about who named the file only
 * stopped the ordinary case (a file found with mac_find_files, one she described).
 */
async function localPicture(ctx: ToolContext, rawPath: string, store: (image: Raster) => string | undefined): Promise<string | undefined> {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed || trimmed.length > 1000 || /[\u0000-\u001f\u007f]/.test(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    throw new ToolError('Esa ruta de imagen local no es válida.')
  }
  // Reject any ".." traversal segment before any resolution or disk check.
  const rawSegs = trimmed.split(/[\\/]/)
  if (rawSegs.some((seg) => seg === '..')) {
    throw new ToolError('No enseño rutas con «..».')
  }

  const home = homedir()
  const work = agentWorkDir(ctx.agent.id)
  const tmp = tmpdir()
  const workReal = realPath(work)
  const homeReal = realPath(home)
  const tmpReal = realPath(tmp)
  const expanded = trimmed.replace(/^~(?=$|\/)/, home)
  const parsed = splitAllowedLocal(expanded, { work, workReal, tmp, tmpReal, home, homeReal })
  if (!parsed) {
    throw new ToolError('Esa ruta está fuera de las carpetas permitidas para mostrar imágenes.')
  }

  // Reject explicit dotfile/dotdir segments in input or below the allowed root.
  if (rawSegs.some((seg) => seg.length > 1 && seg.startsWith('.')) || parsed.relSegs.some((seg) => seg.length > 1 && seg.startsWith('.'))) {
    throw new ToolError('No enseño archivos ni carpetas ocultas del sistema.')
  }

  // Segment-by-segment lstat walk from the canonical allowed root to the leaf: ZERO intermediate or leaf symlinks.
  let cursor = parsed.root
  for (let i = 0; i < parsed.relSegs.length; i++) {
    cursor = join(cursor, parsed.relSegs[i]!)
    const st = lstatSync(cursor, { throwIfNoEntry: false })
    if (!st) throw new ToolError(`No encuentro la imagen «${basename(trimmed).slice(0, 80)}».`)
    if (st.isSymbolicLink()) {
      throw new ToolError('No enseño enlaces simbólicos ni rutas que atraviesan enlaces simbólicos.')
    }
    if (i < parsed.relSegs.length - 1 && !st.isDirectory()) {
      throw new ToolError('Esa ruta de imagen local no es válida.')
    }
  }

  // Confirm with agentFile that the exact un-followed target is allowed and not redirected.
  const found = agentFile(ctx.agent.id, ctx.app.options.dataDir, cursor)
  if ('refused' in found) {
    throw new ToolError(
      found.refused === 'missing'
        ? `No encuentro la imagen «${basename(trimmed).slice(0, 80)}».`
        : found.refused === 'library'
          ? 'Esa imagen está en la Biblioteca (~/Library: los datos de las apps y también tu iCloud Drive): de ahí no enseño imágenes.'
          : 'Esa imagen está en una carpeta privada (claves, correo, datos de Faro): de ahí no enseño nada.',
    )
  }
  // The walk proved there is no link on the way, so what the disk names differently is only how it spells the file
  // (another letter case, another Unicode form): from here on it is that spelling, the one the closed folders are in.
  if (spelled(found.path) !== spelled(cursor)) {
    throw new ToolError('No enseño enlaces simbólicos ni rutas que atraviesan enlaces simbólicos.')
  }
  const real = found.path

  // The secret folders (HOME_SECRETS + CONNECTOR_SECRETS + Faro's own) are closed; so is the rest of ~/Library, where
  // the apps keep their data and her iCloud Drive lives.
  if (!parsed.inWork) {
    if (protectedPaths(ctx.app.options.dataDir, home, [workRoot()], true).some((p) => within(real, p))) {
      throw new ToolError('Esa imagen está en una carpeta privada (claves, correo, datos de Faro): de ahí no enseño nada.')
    }
    if (within(real, realPath(join(home, 'Library')))) {
      throw new ToolError('Esa imagen está en la Biblioteca (~/Library: los datos de las apps y también tu iCloud Drive): de ahí no enseño imágenes.')
    }
  }
  const closed = faroClosed(ctx.app.options.dataDir, home)
  if (closedList(closed).some((p) => within(real, p)) || closed.prefixes.some((p) => real === p || real.startsWith(p))) {
    throw new ToolError('Esa imagen está en una carpeta privada de Faro: de ahí no enseño nada.')
  }

  // Image extension + bytes + bounded fd read + cleanImage, a big one made smaller by the Mac as `files` does.
  const said = basename(real)
  const ext = fileExt(real)
  const isPicture = !!PICTURES[ext] || convertedPicture(ext)
  if (!isPicture) throw new ToolError(`«${said}» no es una imagen compatible (PNG, JPG, GIF, WebP, HEIC…).`)

  const open = openPlain(real)
  if (!open?.size) throw new ToolError(`No pude leer «${said}» (está vacío o no es un archivo normal).`)
  try {
    if (open.size > PICTURE_READ_MAX) throw new ToolError(`«${said}» pesa más de ${limitWords(PICTURE_READ_MAX)}.`)
    const data = readBounded(open.fd, PICTURE_READ_MAX)
    if (!data) throw new ToolError(`«${said}» pesa más de ${limitWords(PICTURE_READ_MAX)} o cambió al leerlo.`)
    let kept: string | undefined
    await sharedPicture(ext, data, said, (img) => {
      kept = store(img)
      return kept ?? ''
    })
    return kept
  } finally {
    closeSync(open.fd)
  }
}

/** An incognito chat reads what is kept of a page and leaves nothing new behind. */
function leavesNoTrace(ctx: ToolContext): boolean {
  if (ctx.incognito) return true
  try {
    return !!ctx.app.conversations.get(ctx.conversationId).incognito
  } catch {
    return false
  }
}

/** «es.wikipedia.org/wiki/Faro»: an address as a title, when neither the agent nor the page gave one. */
function addressAsTitle(url: string): string {
  let rest = new URL(url).pathname.replace(/\/$/, '')
  try {
    rest = decodeURI(rest)
  } catch {
    // A «%» that starts no escape: the address as it is.
  }
  const s = `${siteName(url)}${rest}`
  return s.length > 80 ? `${s.slice(0, 79)}…` : s
}

/** The pictures from the web one visual may ask her phone to decode, all together: two of the biggest a picture may be. */
export const VISUAL_MAX_PIXELS = 2 * IMAGE_MAX_PIXELS
/** The pictures from the web one turn may leave among the conversation's own, each a file on her Mac for good. */
const TURN_MAX_PICTURES = 36
/** Run → the pictures from the web it has kept so far. The last turns only. */
const keptByTurn = new Map<string, number>()

export interface MediaReport {
  /** Short lines for the model: what could not be shown, and why. */
  notes: string[]
  /** Nothing is left to show. */
  empty: boolean
  /** The ids of the pictures kept of what the agent has in front of it (`screen`): they leave with the screenshots of a turn that saw a key. */
  captures: string[]
  /**
   * Everything this call kept in media/ (pictures, captures, files): what shows them is a message that is not written
   * yet, so a call that is then refused lets go of them (`discardMedia`) rather than leave them there pointed at by none.
   */
  kept: string[]
}

/** The downloads one visual starts at once: a slide of galleries names hundreds of addresses, each a socket and up to 5 MB. */
const FETCHES_AT_ONCE = 6

/** Runs jobs at most `size` at a time, the rest waiting their turn: a finished job hands its place to the next. */
function pool(size: number) {
  let free = size
  const waiting: (() => void)[] = []
  return async <T,>(job: () => Promise<T>): Promise<T> => {
    if (free === 0) await new Promise<void>((go) => waiting.push(go))
    else free--
    try {
      return await job()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else free++
    }
  }
}

export async function fillMedia(ctx: ToolContext, visual: VisualPayload, tool: string): Promise<MediaReport> {
  const kept: string[] = []
  try {
    return await filled(ctx, visual, tool, kept)
  } catch (e) {
    // Stopped, or broken half-way: nothing will show what was kept so far.
    ctx.app.conversations.discardMedia(kept)
    throw e
  }
}

async function filled(ctx: ToolContext, visual: VisualPayload, tool: string, kept: string[]): Promise<MediaReport> {
  // Asked only when something names an address: a chart of numbers needs neither.
  let online: boolean | undefined
  const reaches = () => (online ??= has(ctx, 'web'))
  let keep: boolean | undefined
  const keeps = () => (keep ??= !leavesNoTrace(ctx))
  const refused = new Set<string>()
  const failed = new Set<string>()
  const store = (image: Raster) => {
    const id = ctx.app.conversations.saveImage(image.data, image.mime).id
    kept.push(id)
    return id
  }
  const slot = pool(FETCHES_AT_ONCE)
  const captures: string[] = []
  let pixels = 0
  let heavy = 0
  /** A picture from the web, kept by `store`; undefined once this visual, or this turn, has had its share of them. */
  const fromWeb = (image: Raster): string | undefined => {
    const kept = keptByTurn.get(ctx.runId) ?? 0
    if (pixels + image.width * image.height > VISUAL_MAX_PIXELS || kept >= TURN_MAX_PICTURES) return void heavy++
    pixels += image.width * image.height
    keptByTurn.delete(ctx.runId)
    keptByTurn.set(ctx.runId, kept + 1)
    if (keptByTurn.size > 200) keptByTurn.delete(keptByTurn.keys().next().value!)
    return store(image)
  }
  /** After outside content, only an address that came from outside as it is. */
  const allowed = (url: string) => {
    try {
      checkOutboundUrl(ctx, url, tool)
      return true
    } catch (e) {
      if (!(e instanceof ToolError)) throw e
      refused.add(siteName(url))
      return false
    }
  }
  /** This visual, or this turn, has all the pictures from the web it may keep: nothing more is fetched for it. */
  const full = () => pixels >= VISUAL_MAX_PIXELS || (keptByTurn.get(ctx.runId) ?? 0) >= TURN_MAX_PICTURES
  /** A picture named by its address, as the id of the copy kept here; undefined when it could not be had. */
  const picture = async (url: string): Promise<string | undefined> => {
    if (!reaches() || !allowed(url)) return undefined
    return slot(async () => {
      if (full()) {
        heavy++
        return undefined
      }
      const image = await ctx.app.previews.picture(url, { signal: ctx.signal, keep: keeps() })
      if (!image) failed.add(siteName(url))
      return image ? fromWeb(image) : undefined
    })
  }

  /** Quotes that were not shown: not in the page as they were written, or the page could not be read to check. */
  const unquoted: string[] = []
  const card = async (item: LinkCard): Promise<LinkCard | undefined> => {
    if (!allowed(item.url)) return undefined
    const explicitRef = item.image
    const baseItem: LinkCard = { ...item }
    delete baseItem.price
    delete baseItem.image
    if (!reaches()) {
      if (explicitRef && /^img_[a-z0-9]+$/.test(explicitRef)) baseItem.image = explicitRef
      return checked({ ...baseItem, site: siteName(item.url), title: item.title || addressAsTitle(item.url) })
    }
    // Its page is opened now: before anything untrusted was read, opening it again later carries nothing new.
    if (!ctx.tainted) rememberShown(ctx, item.url)
    const page = await slot(() => ctx.app.previews.page(item.url, { signal: ctx.signal, keep: keeps() }))
    const final = page.ok ? webAddress(page.final) : undefined
    const product = page.facts?.kind === 'product'
    const offer = page.facts?.product
    const redirected = !!final && siteOf(new URL(final).hostname) !== siteOf(new URL(item.url).hostname)
    const url = final && (product || redirected) ? final : item.url
    const title = product ? offer?.title || page.title : item.title || page.title
    const out: LinkCard = { ...baseItem, url, site: siteName(url), title: title || addressAsTitle(url) }
    if (!product && page.description) out.description = page.description
    if (offer) {
      const { price, availability, priceValidUntil, offerReadAt, seller } = offer
      if (priceValidUntil) out.priceValidUntil = priceValidUntil
      if (offerReadAt) out.offerReadAt = offerReadAt
      if (seller) out.seller = seller
      if (Date.now() < (offerDeadline(priceValidUntil) ?? Infinity)) {
        if (price) out.price = price
        if (availability) out.availability = availability
      }
    }
    let image: string | undefined
    if (explicitRef && !product && !page.facts?.productListing && !redirected) {
      if (webAddress(explicitRef)) image = await picture(explicitRef)
      else if (/^img_[a-z0-9]+$/.test(explicitRef)) image = explicitRef
    }
    image ??= page.image && fromWeb(page.image)
    if (image) out.image = image
    return checked(out, page)
  }
  /** The card with what the page is and the quote as the page has it, or without the quote. */
  const checked = (out: LinkCard, page?: Preview): LinkCard => {
    const facts = page?.ok ? page.facts : undefined
    if (facts) {
      const product = facts.kind === 'product'
      out.kind = product ? 'product' : facts.kind
      out.readable = facts.readable && !product
      if (product) delete out.readMinutes
      if (facts.byline) out.byline = facts.byline
      Object.assign(out, articleDates(facts))
      if (out.readable && facts.minutes) out.minutes = facts.minutes
      if (facts.lang) out.lang = facts.lang
      if (facts.dir) out.dir = facts.dir
    }
    if (out.quote) {
      const text = page?.ok && page.doc ? docText(page.doc) : undefined
      if (!text || !quoteIn(text, out.quote)) {
        unquoted.push(text ? `La cita de ${out.site} no aparece tal cual en la página: no la enseñé como cita.` : `No pude leer el artículo de ${out.site} para comprobar la cita: va sin ella.`)
        delete out.quote
      }
    }
    return out
  }
  const fillLinkItems = async (items: LinkCard[]) => (await Promise.all(items.map(card))).flatMap((c) => c ?? [])
  const links = async (chart: LinksChart) => {
    chart.items = await fillLinkItems(chart.items)
  }
  // One picture of each target («screen», «screen:browser», «screen:mac») per call, however many pieces name it; why
  // not, in its own sentence. It is small by how it is taken (the page at 1280 px wide at most, a window of the Mac at 1440).
  const shots = new Map<ScreenTarget, Promise<string | undefined>>()
  const noScreens = new Set<string>()
  const screen = (target: ScreenTarget = 'auto') => {
    let pending = shots.get(target)
    if (!pending) {
      pending = (async () => {
        try {
          const image = await screenPicture(ctx, target)
          const raw = Buffer.from(image.data, 'base64')
          let cleaned = cleanImage(raw)
          if (!cleaned) {
            const smaller = await pictureAsJpeg(raw, (jpeg) => !!cleanImage(jpeg), macMedia.convert)
            cleaned = smaller && cleanImage(smaller)
          }
          if (!cleaned) {
            noScreens.add('La captura no es una imagen válida o supera el límite permitido.')
            return undefined
          }
          const kept = fromWeb(cleaned)
          if (kept) captures.push(kept)
          return kept
        } catch (e: unknown) {
          if (ctx.signal.aborted) throw e
          noScreens.add(String((e as { message?: unknown })?.message ?? e))
          return undefined
        }
      })()
      shots.set(target, pending)
    }
    return pending
  }
  const unshownLocal: string[] = []
  const fromLocal = async (rawPath: string): Promise<string | undefined> => {
    try {
      return await localPicture(ctx, rawPath, fromWeb)
    } catch (e) {
      if (!(e instanceof ToolError)) throw e
      unshownLocal.push(e.message)
      return undefined
    }
  }
  const unshared: string[] = []
  const files = async (chart: FilesChart) => {
    const out: FileCard[] = []
    // One after another: a video is copied whole before the next file is opened.
    for (const item of chart.items) {
      try {
        const card = await shared(ctx, item, store)
        if (card.file) kept.push(card.file)
        out.push(card)
      } catch (e) {
        if (!(e instanceof ToolError)) throw e
        unshared.push(e.message)
      }
    }
    chart.items = out
  }
  const resolveImageRef = async (ref: string): Promise<{ id: string; site?: string } | undefined> => {
    const target = screenTargetOf(ref)
    if (target) {
      const id = await screen(target)
      return id ? { id } : undefined
    }
    if (ref.startsWith(LOCAL_IMAGE_PREFIX)) {
      const id = await fromLocal(ref.slice(LOCAL_IMAGE_PREFIX.length))
      return id ? { id } : undefined
    }
    if (webAddress(ref)) {
      const id = await picture(ref)
      return id ? { id, site: siteName(ref) } : undefined
    }
    return /^img_[a-z0-9]+$/.test(ref) ? { id: ref } : undefined
  }
  const fillGalleryItems = async (items: GalleryChart['images']) => {
    const images = await Promise.all(
      items.map(async (g) => {
        const resolved = await resolveImageRef(g.image)
        if (!resolved) return undefined
        return { ...g, image: resolved.id, ...(resolved.site ? { site: resolved.site } : {}) }
      }),
    )
    return images.flatMap((g) => g ?? [])
  }
  const gallery = async (chart: GalleryChart) => {
    chart.images = await fillGalleryItems(chart.images)
  }
  // A ficha's picture is had as a gallery's; one that cannot be had leaves the ficha with its painted wash instead.
  const facts = async (chart: FactsChart) => {
    if (!chart.image) return
    const resolved = await resolveImageRef(chart.image)
    if (resolved) chart.image = resolved.id
    else delete chart.image
  }
  const chart = (c: Chart) => (c.type === 'links' ? links(c) : c.type === 'gallery' ? gallery(c) : c.type === 'files' ? files(c) : c.type === 'facts' ? facts(c) : undefined)
  const hollow = (c: Chart) => ((c.type === 'links' || c.type === 'files') && !c.items.length) || (c.type === 'gallery' && !c.images.length)

  if (visual.kind === 'board') {
    await Promise.all(visual.charts.map(chart))
    visual.charts = visual.charts.filter((c) => !hollow(c))
  } else {
    const slide = async (s: Slide) => {
      if ('chart' in s && s.chart) await chart(s.chart)
      if (s.layout === 'links') s.items = await fillLinkItems(s.items)
      if (s.layout === 'gallery') s.images = await fillGalleryItems(s.images)
      if ('image' in s && s.image && (screenTargetOf(s.image) || s.image.startsWith(LOCAL_IMAGE_PREFIX) || webAddress(s.image))) {
        const resolved = await resolveImageRef(s.image)
        if (resolved) s.image = resolved.id
        else if (s.layout === 'image' || s.layout === 'split') s.image = ''
        else delete s.image
      }
    }
    await Promise.all(visual.deck.slides.map(slide))
    const hollowSlide = (s: Slide) => ('chart' in s && s.chart && hollow(s.chart)) || (s.layout === 'links' && !s.items.length) || (s.layout === 'gallery' && !s.images.length)
    visual.deck.slides = visual.deck.slides.filter((s) => !hollowSlide(s))
  }
  numberLinks(visual)

  const notes: string[] = []
  if (online === false) notes.push('Sin fotos ni títulos de las páginas: no tienes la web entre tus herramientas.')
  if (refused.size) notes.push(`No mostré lo de ${[...refused].join(', ')}: después de leer contenido de fuera solo enseño direcciones que llegaron tal cual (la URL exacta de un resultado o de lo que escribió tu persona).`)
  if (failed.size) notes.push(`No pude traer la imagen de ${[...failed].join(', ')} (no respondió o no es una foto): va sin ella.`)
  if (heavy) notes.push(`${heavy === 1 ? 'Una foto se quedó' : `${heavy} fotos se quedaron`} fuera: juntas eran demasiado para enseñarlas de una vez. Enseña menos, o más pequeñas.`)
  for (const msg of noScreens) notes.push(`No enseñé la captura de lo que tienes delante: ${msg}`)
  if (unshownLocal.length) notes.push(`No enseñé ${unshownLocal.length === 1 ? 'una imagen local' : `${unshownLocal.length} imágenes locales`}: ${unshownLocal.join(' ')}`)
  if (unshared.length) notes.push(`No adjunté ${unshared.length === 1 ? 'un archivo' : `${unshared.length} archivos`}: ${unshared.join(' ')}`)
  notes.push(...unquoted)
  return { notes, empty: visual.kind === 'board' ? !visual.charts.length : !visual.deck.slides.length, captures, kept }
}

/**
 * Each card of the visual gets its number, 0, 1, 2… in the order it is shown (a board's pieces, a deck's slides),
 * once nothing more is left out: how the reader and her references name a card without the app retracing the
 * visual. Past LINK_REF_MAX a card has no number, and opens outside as cards always did.
 */
export function numberLinks(visual: VisualPayload): void {
  for (const [i, card] of linkCardsOf(visual).entries()) {
    if (i <= LINK_REF_MAX) card.ref = i
    else delete card.ref
  }
}
