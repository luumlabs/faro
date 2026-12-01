// Builds the app icons, launch images and optional size review sheet from shared/faro-mark.ts.
import { app, BrowserWindow } from 'electron'
import { deflateSync } from 'node:zlib'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildPaintedIcon, previewPaintedIcon } from './painted-icon.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../../..')
const args = process.argv.slice(2)
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const sheetDir = opt('--sheet') ? resolve(opt('--sheet')) : null
const FRAME_URL = pathToFileURL(join(HERE, 'icon-frame.mjs')).href

app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.disableHardwareAcceleration()
app.dock?.hide()

let win
let tmp
async function page() {
  if (win) return win
  tmp = mkdtempSync(join(tmpdir(), 'faro-icons-'))
  writeFileSync(join(tmp, 'blank.html'), '<meta charset=utf-8><body style="margin:0">')
  win = new BrowserWindow({ show: false, width: 1600, height: 1200, webPreferences: { offscreen: true, sandbox: true } })
  await win.loadFile(join(tmp, 'blank.html'))
  return win
}

async function run(body) {
  const w = await page()
  return w.webContents.executeJavaScript(`(async () => {
    const M = await import(${JSON.stringify(FRAME_URL)})
    const A = (window.__art ??= {})
    const png = (c) => c.toDataURL('image/png')
    ${body}
  })()`)
}

// ── PNG sin canal alfa (los iconos de iOS tienen que ser opacos) ──────────────────────────────────────────────────────
const CRC = new Int32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c
})
const crc32 = (b) => {
  let c = -1
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function opaquePng({ rgba, size }) {
  const raw = Buffer.alloc((size * 3 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4
      const o = y * (size * 3 + 1) + 1 + x * 3
      raw[o] = rgba[i]
      raw[o + 1] = rgba[i + 1]
      raw[o + 2] = rgba[i + 2]
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const write = (file, data) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
}

async function capture(html, out, width = 1800) {
  const file = out.replace(/\.png$/, '.html')
  writeFileSync(file, html)
  const w = new BrowserWindow({ show: false, width, height: 400, webPreferences: { offscreen: true, sandbox: true } })
  await w.loadFile(file)
  const height = await w.webContents.executeJavaScript('document.documentElement.scrollHeight')
  w.setContentSize(width, height)
  await new Promise((ok) => setTimeout(ok, 400))
  const img = await w.webContents.capturePage({ x: 0, y: 0, width, height })
  write(out, img.toPNG())
  w.destroy()
  rmSync(file, { force: true })
  console.log(`✓ lámina en ${out}`)
}

app.whenReady().then(async () => {
  try {
    const ctx = { root: ROOT, run, write, opaquePng, capture }
    if (sheetDir) await previewPaintedIcon(ctx, sheetDir)
    if (!args.includes('--no-repo')) {
      await buildPaintedIcon(ctx)
    }
  } catch (e) {
    console.error(e)
    process.exitCode = 1
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    app.quit()
  }
})
