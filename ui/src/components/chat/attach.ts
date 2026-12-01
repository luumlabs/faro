/*
 * What may be attached to a message (ui/test/attach.test.ts): pictures and documents, picked together.
 *
 * The server takes at most six images per message (png, jpeg, webp, gif or heic) and five documents of at most
 * 10 MB each (PDF, Word, .xlsx, text, CSV, saved pages: server/src/services/attachments.ts), inside a 30 MB request
 * (server/src/api/http.ts). Anything else is refused here, with a reason the composer can say in one sentence,
 * instead of as a failed send.
 */

export const IMAGE_LIMIT = 6
export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic'] as const
/** One picture, as a file. */
export const IMAGE_MAX_BYTES = 12_000_000
export const FILE_LIMIT = 5
/** One document, as a file. */
export const FILE_MAX_BYTES = 10_000_000
/** All of a message's pictures and documents together, as files: base64 makes them a third larger, and the request holds 30 MB. */
export const ATTACHED_MAX_BYTES = 20_000_000

const BY_EXTENSION: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heic' }

/** The kinds of document a chip is drawn for (the server's own: StoredFile.kind). */
export type DocKind = 'pdf' | 'word' | 'sheet' | 'text' | 'web'

const DOC_KINDS: Record<string, DocKind> = {
  pdf: 'pdf',
  docx: 'word', doc: 'word', odt: 'word', rtf: 'word',
  xlsx: 'sheet', csv: 'sheet', tsv: 'sheet',
  txt: 'text', md: 'text', markdown: 'text', json: 'text', log: 'text', xml: 'text', yaml: 'text', yml: 'text', ics: 'text', vcf: 'text',
  html: 'web', htm: 'web',
}

/** Programs, scripts, installers and compressed files: the server never opens them, so they get their own sentence. */
const NEVER = new Set([
  'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'ps1', 'vbs', 'js', 'mjs', 'app', 'dmg', 'pkg', 'command', 'sh', 'bash', 'zsh', 'py', 'rb', 'pl', 'php', 'jar', 'apk', 'ipa', 'deb', 'rpm', 'bin', 'dll', 'dylib', 'so', 'scpt', 'workflow', 'shortcut',
  'zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'iso',
])

/**
 * What the «+» offers: the pictures, then the documents by extension and by type (the iPhone's file picker greys
 * out what it cannot match to one of these, and offers Photos next to Files because both are here).
 */
export const ACCEPT = [
  'image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,.heic,.heif',
  Object.keys(DOC_KINDS).map((ext) => `.${ext}`).join(','),
  'application/pdf,text/plain,text/csv,text/markdown,text/html,application/json,application/rtf,application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.oasis.opendocument.text',
].join(',')

const extension = (name: string | undefined) => /\.([A-Za-z0-9]{1,10})$/.exec((name ?? '').trim())?.[1]?.toLowerCase() ?? ''

/** The mime the server will take for this picture, or undefined. A phone's photo often has no type, only its name. */
export function imageMime(file: { type?: string; name?: string }): string | undefined {
  const type = (file.type ?? '').toLowerCase()
  if (type === 'image/heif') return 'image/heic'
  if (type === 'image/jpg') return 'image/jpeg'
  if ((IMAGE_MIMES as readonly string[]).includes(type)) return type
  if (type) return undefined
  return BY_EXTENSION[extension(file.name)]
}

/**
 * The kind of document this file is, by its name — the server decides the same way (a browser's type for a CSV
 * or a Markdown file is whatever the system has installed), and checks the bytes.
 */
export function docKind(file: { name?: string }): DocKind | undefined {
  return DOC_KINDS[extension(file.name)]
}

/**
 * Why something was left out: a kind Faro cannot read · a program or a compressed file · a picture too heavy ·
 * a document too heavy · all of it too heavy together · too many pictures · too many documents.
 */
export type Refusal = 'type' | 'program' | 'size' | 'docSize' | 'total' | 'count' | 'docCount'

export interface Picking<T> {
  images: { file: T; mime: string }[]
  docs: { file: T; kind: DocKind }[]
  /** The first reason something was left out. */
  refused?: Refusal
}

/**
 * Which of the offered files go in, given what is already attached: in order, pictures until there are six,
 * documents until there are five, and both while the room lasts.
 */
export function pickAttachments<T extends { type?: string; name?: string; size: number }>(offered: readonly T[], have: { images: number; docs: number; bytes: number } = { images: 0, docs: 0, bytes: 0 }): Picking<T> {
  const out: Picking<T> = { images: [], docs: [] }
  let { images, docs, bytes } = have
  const refuse = (why: Refusal) => void (out.refused ??= why)
  for (const file of offered) {
    const mime = imageMime(file)
    const kind = mime ? undefined : docKind(file)
    if (!mime && !kind) refuse(NEVER.has(extension(file.name)) ? 'program' : 'type')
    else if (mime ? images >= IMAGE_LIMIT : docs >= FILE_LIMIT) refuse(mime ? 'count' : 'docCount')
    else if (file.size > (mime ? IMAGE_MAX_BYTES : FILE_MAX_BYTES)) refuse(mime ? 'size' : 'docSize')
    else if (bytes + file.size > ATTACHED_MAX_BYTES) refuse('total')
    else if (mime) {
      out.images.push({ file, mime })
      images++
      bytes += file.size
    } else {
      out.docs.push({ file, kind: kind! })
      docs++
      bytes += file.size
    }
  }
  return out
}

// ── A document's chip ──

/** A file name short enough for a chip: its beginning and its end (the extension always shows), cut in the middle. */
export function shortName(name: string, max = 28): string {
  const chars = [...name]
  if (chars.length <= max) return name
  // The end: the extension and a few characters before it (a year, a version), which tell two long names apart.
  const ext = extension(name).length
  const tail = Math.min(12, ext ? ext + 6 : 6)
  return `${chars.slice(0, max - tail - 1).join('').trimEnd()}…${chars.slice(-tail).join('').trimStart()}`
}

/** The extension of each kind of picture the chat shows. */
const PICTURE_EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }

/**
 * The name a file leaves with when she keeps it: its own, with the extension of what it is. A photo the Mac made a
 * JPEG (an iPhone's HEIC, a TIFF) leaves as one: «Atardecer.heic» is kept as «Atardecer.jpg».
 */
export function keptName(name: string, mime: string): string {
  const ext = PICTURE_EXT[mime]
  const has = /\.([A-Za-z0-9]{1,5})$/.exec(name)
  const own = has?.[1]?.toLowerCase()
  if (!ext || own === ext || (ext === 'jpg' && own === 'jpeg')) return name
  return `${has ? name.slice(0, -has[0].length) : name}.${ext}`
}

/** A size in the units she knows, as numbers for the catalog («240 KB», «1,2 MB», «1,4 GB»: a video Faro hands her). */
export function sizeParts(bytes: number): { unit: 'kb' | 'mb' | 'gb'; n: number } {
  if (bytes < 1_000_000) return { unit: 'kb', n: Math.max(1, Math.round(bytes / 1000)) }
  if (bytes < 1_000_000_000) return { unit: 'mb', n: Math.round(bytes / 100_000) / 10 }
  return { unit: 'gb', n: Math.round(bytes / 100_000_000) / 10 }
}

/** How long a video or a sound lasts, as a player says it: «0:42», «12:05», «1:03:09». */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const two = (n: number) => String(n).padStart(2, '0')
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`
}

/** What a chip shows of a document, picked here or stored by the server. */
export interface DocRef {
  id?: string
  name: string
  size: number
  kind: DocKind
}

/** The documents of a message as chips: only what has a name and a size (an older server sends none). */
export function docRefs(files: unknown): DocRef[] {
  if (!Array.isArray(files)) return []
  return files.flatMap((f): DocRef[] => {
    if (!f || typeof f.name !== 'string' || !f.name) return []
    const kind = typeof f.kind === 'string' && ['pdf', 'word', 'sheet', 'text', 'web'].includes(f.kind) ? (f.kind as DocKind) : (docKind(f) ?? 'text')
    return [{ id: typeof f.id === 'string' ? f.id : undefined, name: f.name, size: Number(f.size) || 0, kind }]
  })
}
