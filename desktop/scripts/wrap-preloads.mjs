import { readFileSync, writeFileSync } from 'node:fs'
const dist = new URL('../dist/', import.meta.url)
for (const [source, target] of [['chrome-extension-api.preload.js', 'chrome-extension-api.frame-preload.js'], ['pass-preload.cjs', 'pass-frame-preload.cjs']]) {
  const body = readFileSync(new URL(source, dist), 'utf8')
  writeFileSync(new URL(target, dist), `"use strict";\n// The original preload keeps its main-frame scope. Worker registration uses the unwrapped original.\nif (process.isMainFrame) {\n${body}\n}\n`)
}
