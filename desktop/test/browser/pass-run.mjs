import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdtempSync, cpSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
const here = dirname(fileURLToPath(import.meta.url)), desktop = resolve(here, '../..')
const require = createRequire(join(desktop, 'package.json'))
const dir = mkdtempSync(join(tmpdir(), 'faro-pass-host-'))
buildSync({entryPoints:[join(here,'pass.ts')],bundle:true,platform:'node',format:'cjs',external:['electron'],outfile:join(dir,'harness.cjs')})
for (const name of ['pass-preload.cjs','chrome-extension-api.preload.js']) cpSync(join(desktop,'dist',name),join(dir,name))
const env = {...process.env,NODE_ENV:'production'}; delete env.ELECTRON_RUN_AS_NODE
const r = spawnSync(require('electron'),[join(dir,'harness.cjs'),dir,desktop],{env,stdio:'inherit',timeout:95000})
console.log(dir); console.log(readFileSync(join(dir,'result.json'),'utf8'))
process.exit(r.status ?? 1)
