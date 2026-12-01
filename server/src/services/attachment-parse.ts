import { inflateRawSync } from 'node:zlib'

/*
 * The readers of an attached document that are Faro's own code (services/attachment-text.ts): plain text, saved web
 * pages and .xlsx. They run in a worker thread (services/attachment-reader.ts), never on the server's, and are
 * written for a file made to hurt:
 *
 *   - one walk over the text, forward only. No pattern here can start over at every opening that never closes
 *     (`<row>` 80 000 times held the server for seconds): a closing that is missing is looked for once and the
 *     reading stops there;
 *   - the text is cut to what is kept BEFORE it is cleaned, and a workbook's cells, rows and total are capped, so a
 *     small file cannot be multiplied into hundreds of megabytes (one long shared string named by every cell).
 *
 * No imports from the rest of the server: this is all a worker needs to load.
 */

/** Text kept from one file (services/attachments.ts FILE_TEXT_KEPT is this number). */
export const TEXT_KEPT = 2_000_000

/** As the model reads it: one kind of line break, no control characters, no runs of blank lines, a ceiling. */
export function tidy(text: string): string {
  // Cut first (with room for what cleaning removes): nothing below ever works on more than twice what is kept.
  const lines = text
    .slice(0, TEXT_KEPT * 2)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f﻿]/g, '')
    .split('\n')
  // Line by line: a pattern for «spaces before a line break» starts over at every space of a line that has none.
  for (let i = 0; i < lines.length; i++) lines[i] = lines[i]!.trimEnd()
  return lines.join('\n').replace(/\n{4,}/g, '\n\n\n').trim().slice(0, TEXT_KEPT)
}

/** Text as its bytes say: a byte-order mark decides; otherwise UTF-8, and Windows-1252 when it is not valid UTF-8. */
export function decodeText(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data)
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return new TextDecoder('windows-1252').decode(data)
  }
}

// ── zip (.xlsx) ──

export interface ZipEntry {
  method: number
  offset: number
  compressed: number
  size: number
}

const ZIP_ENTRIES = 5000
/** One inflated part of a workbook, and all of them together: a small file that unfolds into gigabytes is refused. */
const PART_MAX = 40 * 1024 * 1024
const PARTS_MAX = 80 * 1024 * 1024

/** A zip's entries by name, from its central directory. Nothing is written anywhere. */
export function zipEntries(zip: Buffer): Map<string, ZipEntry> {
  const out = new Map<string, ZipEntry>()
  let end = -1
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i
      break
    }
  }
  if (end < 0) throw new Error('not a zip')
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  if (count > ZIP_ENTRIES || at === 0xffffffff) throw new Error('zip too large')
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) throw new Error('bad zip directory')
    const nameLength = zip.readUInt16LE(at + 28)
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    out.set(name, { method: zip.readUInt16LE(at + 10), compressed: zip.readUInt32LE(at + 20), size: zip.readUInt32LE(at + 24), offset: zip.readUInt32LE(at + 42) })
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }
  return out
}

/** One entry's bytes (stored or deflated), never more than `max`. */
export function zipRead(zip: Buffer, entry: ZipEntry, max = PART_MAX): Buffer {
  if (entry.size > max) throw new Error('zip entry too large')
  if (entry.offset + 30 > zip.length || zip.readUInt32LE(entry.offset) !== 0x04034b50) throw new Error('bad zip entry')
  const start = entry.offset + 30 + zip.readUInt16LE(entry.offset + 26) + zip.readUInt16LE(entry.offset + 28)
  const raw = zip.subarray(start, start + entry.compressed)
  if (entry.method === 0) return raw
  if (entry.method !== 8) throw new Error('zip method not supported')
  return inflateRawSync(raw, { maxOutputLength: max })
}

// ── XML, walked forward ──

/** What is read of one opening tag's attributes: a tag longer than this is not a cell or a sheet anyone wrote. */
const TAG_MAX = 4096

interface Tag {
  /** The tag's attributes (what follows its name, cut to TAG_MAX). */
  attrs: string
  /** Where its content starts (just after `>`). */
  end: number
  selfClosing: boolean
}

/** After a tag's name: the end of the tag, or white space before its attributes. */
const endsName = (code: number) => code === 62 || code === 47 || code === 32 || code === 9 || code === 10 || code === 13

/** Every opening tag `<name …>` of a part, in order, in one walk; a tag that never ends stops the walk. */
function* openings(xml: string, name: string): Generator<Tag> {
  const open = `<${name}`
  let at = 0
  for (;;) {
    const start = xml.indexOf(open, at)
    if (start < 0) return
    at = start + open.length
    if (!endsName(xml.charCodeAt(at))) continue
    const close = xml.indexOf('>', at)
    if (close < 0) return
    yield { attrs: xml.slice(at, Math.min(close, at + TAG_MAX)), end: close + 1, selfClosing: xml.charCodeAt(close - 1) === 47 }
    at = close + 1
  }
}

/**
 * Every element `<name …>…</name>` of a part, in order, with its content; the walk goes on after each closing, and
 * stops for good at the first opening whose closing is missing (it is looked for once, not once per opening).
 */
function* elements(xml: string, name: string): Generator<Tag & { inner: string }> {
  const open = `<${name}`
  const closing = `</${name}>`
  let at = 0
  for (;;) {
    const start = xml.indexOf(open, at)
    if (start < 0) return
    at = start + open.length
    if (!endsName(xml.charCodeAt(at))) continue
    const gt = xml.indexOf('>', at)
    if (gt < 0) return
    const attrs = xml.slice(at, Math.min(gt, at + TAG_MAX))
    if (xml.charCodeAt(gt - 1) === 47) {
      yield { attrs, end: gt + 1, selfClosing: true, inner: '' }
      at = gt + 1
      continue
    }
    const close = xml.indexOf(closing, gt + 1)
    if (close < 0) return
    yield { attrs, end: gt + 1, selfClosing: false, inner: xml.slice(gt + 1, close) }
    at = close + closing.length
  }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const unxml = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|\w{1,10});/g, (m, e: string) => {
    if (e[0] !== '#') return XML_ENTITIES[e] ?? m
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })

/** An attribute of an opening tag (its `attrs`, already cut to TAG_MAX). */
function xmlAttr(attrs: string, name: string): string | undefined {
  const key = `${name}="`
  let at = 0
  for (;;) {
    const found = attrs.indexOf(key, at)
    if (found < 0) return undefined
    at = found + key.length
    if (found > 0 && !endsName(attrs.charCodeAt(found - 1))) continue
    const close = attrs.indexOf('"', at)
    return close < 0 ? undefined : attrs.slice(at, close)
  }
}

// ── .xlsx ──

/** What is kept of one cell (Excel's own limit for a cell's text) and of one row. */
const CELL_MAX = 32_767
const ROW_MAX = 200_000
/** Columns of one row (Excel's last column is XFD) and string items of one workbook that are read. */
const COLUMNS_MAX = 16_384
const SHARED_MAX = 1_000_000

/** A cell's text on one line of a tab-separated row, cut to what a cell holds. */
const cellText = (value: string) => value.slice(0, CELL_MAX).replace(/[\t\r\n]+/g, ' ').trim()

/** The words of a string item or an inline string: its <t> runs, without the phonetic guide. */
function runsText(xml: string): string {
  let out = ''
  let at = 0
  while (out.length < CELL_MAX) {
    const lt = xml.indexOf('<', at)
    if (lt < 0) break
    at = lt + 1
    if (xml.startsWith('rPh', at) && endsName(xml.charCodeAt(at + 3))) {
      const close = xml.indexOf('</rPh>', at)
      if (close < 0) break
      at = close + 6
    } else if (xml.charCodeAt(at) === 116 && endsName(xml.charCodeAt(at + 1))) {
      const gt = xml.indexOf('>', at)
      if (gt < 0) break
      at = gt + 1
      if (xml.charCodeAt(gt - 1) === 47) continue
      const close = xml.indexOf('</t>', at)
      if (close < 0) break
      out += unxml(xml.slice(at, Math.min(close, at + CELL_MAX)))
      at = close + 4
    }
  }
  return out
}

/** Built-in number formats that are dates or times (ECMA-376 §18.8.30). */
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])

/** A number format's code without its quoted text, bracketed parts and escaped characters, read in one walk. */
function formatLetters(code: string): string {
  let out = ''
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!
    if (c === '\\') i++
    else if (c === '"' || c === '[') {
      const close = code.indexOf(c === '"' ? '"' : ']', i + 1)
      if (close < 0) break
      i = close
    } else out += c
  }
  return out
}

/** Which cell styles show a date: a serial number under one of them is written as the date it stands for. */
function dateStyles(styles: string): boolean[] {
  const custom = new Set<number>()
  for (const tag of openings(styles, 'numFmt')) {
    if (/[dmyhs]/i.test(formatLetters(unxml(xmlAttr(tag.attrs, 'formatCode') ?? '')))) custom.add(Number(xmlAttr(tag.attrs, 'numFmtId')))
  }
  const out: boolean[] = []
  for (const xfs of elements(styles, 'cellXfs')) {
    for (const tag of openings(xfs.inner, 'xf')) {
      const id = Number(xmlAttr(tag.attrs, 'numFmtId') ?? 0)
      out.push(DATE_FORMATS.has(id) || custom.has(id))
    }
    break
  }
  return out
}

/** An Excel day number as a date (and the time, when it has one). */
function serialDate(serial: number, from1904: boolean): string | undefined {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return undefined
  // Day 0 is 1899-12-30 (so that Excel's nonexistent 29 February 1900 keeps later dates right), or 1904-01-01.
  const ms = Math.round((serial + (from1904 ? 1462 : 0) - 25_569) * 86_400_000)
  const iso = new Date(ms).toISOString()
  if (serial < 1) return iso.slice(11, 16)
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

/** "C5" → 2 (the column, from zero). */
function columnOf(ref: string | undefined): number | undefined {
  const letters = /^[A-Z]{1,3}/.exec(ref ?? '')?.[0]
  if (!letters) return undefined
  let n = 0
  for (const c of letters) n = n * 26 + (c.charCodeAt(0) - 64)
  return n - 1
}

/** The value between `<v>` and `</v>` of a cell, if it has one. */
function cellValue(inner: string): string | undefined {
  const open = inner.indexOf('<v>')
  const close = open < 0 ? -1 : inner.indexOf('</v>', open + 3)
  return close < 0 ? undefined : inner.slice(open + 3, Math.min(close, open + 3 + CELL_MAX))
}

/** A workbook as text: each sheet under its name, a line per row, cells separated by tabs (values, not formulas). */
export function sheetText(data: Buffer): string {
  const entries = zipEntries(data)
  let budget = PARTS_MAX
  const part = (name: string): string | undefined => {
    const entry = entries.get(name)
    if (!entry) return undefined
    const bytes = zipRead(data, entry, Math.min(PART_MAX, budget))
    budget -= bytes.length
    return bytes.toString('utf8')
  }
  const workbook = part('xl/workbook.xml')
  if (!workbook) throw new Error('not a workbook')
  let from1904 = false
  for (const tag of openings(workbook, 'workbookPr')) from1904 ||= /^(1|true)$/.test(xmlAttr(tag.attrs, 'date1904') ?? '')
  const targets = new Map<string, string>()
  for (const tag of openings(part('xl/_rels/workbook.xml.rels') ?? '', 'Relationship')) {
    const id = xmlAttr(tag.attrs, 'Id')
    const target = xmlAttr(tag.attrs, 'Target')
    if (id && target) {
      const clean = target.replace(/^\/+/, '').replace(/^(?:\.\/)+/, '')
      targets.set(id, target.startsWith('/') || clean.startsWith('xl/') ? clean : `xl/${clean}`)
    }
  }
  // Each string item is cleaned and cut once, here: the cells that name it share that one string.
  const shared: string[] = []
  for (const item of elements(part('xl/sharedStrings.xml') ?? '', 'si')) {
    if (shared.length >= SHARED_MAX) break
    shared.push(cellText(runsText(item.inner)))
  }
  const dates = dateStyles(part('xl/styles.xml') ?? '')
  const out: string[] = []
  let length = 0
  for (const sheet of openings(workbook, 'sheet')) {
    if (length >= TEXT_KEPT) break
    const target = targets.get(xmlAttr(sheet.attrs, 'r:id') ?? '')
    const xml = target ? part(target) : undefined
    if (!xml) continue
    const lines: string[] = []
    for (const row of elements(xml, 'row')) {
      if (length >= TEXT_KEPT) break
      const cells: string[] = []
      let width = 0
      for (const c of elements(row.inner, 'c')) {
        if (width >= ROW_MAX || cells.length >= COLUMNS_MAX) break
        const type = xmlAttr(c.attrs, 't')
        const raw = cellValue(c.inner)
        let value = ''
        if (type === 'inlineStr') value = cellText(runsText(c.inner))
        else if (raw === undefined) value = ''
        else if (type === 's') value = shared[Number(raw)] ?? ''
        else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE'
        else if (type === 'str' || type === 'e' || type === 'd') value = cellText(unxml(raw))
        else value = cellText((dates[Number(xmlAttr(c.attrs, 's') ?? -1)] ? serialDate(Number(raw), from1904) : undefined) ?? raw)
        const at = columnOf(xmlAttr(c.attrs, 'r')) ?? cells.length
        // A sheet that names a far column for one cell does not get thousands of empty ones before it.
        if (at > cells.length + 200) continue
        while (cells.length < at) cells.push('')
        cells[at] = value
        width += value.length + 1
      }
      while (cells.length && !cells[cells.length - 1]) cells.pop()
      if (!cells.length) continue
      const line = cells.join('\t')
      lines.push(line)
      length += line.length + 1
    }
    if (lines.length) out.push(`## ${unxml(xmlAttr(sheet.attrs, 'name') ?? '').replace(/\s+/g, ' ').trim() || 'Hoja'}\n${lines.join('\n')}`)
  }
  return out.join('\n\n')
}
