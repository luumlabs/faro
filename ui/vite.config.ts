import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Faro's license, its additional terms, its marks and the third-party notices travel with the interface, so they are
// inside every app built from it (the Mac app and the iPhone and iPad app).
const LEGAL = ['LICENSE.md', 'NOTICE.md', 'TRADEMARKS.md', 'THIRD_PARTY_NOTICES.md']
const legal = (): Plugin => ({
  name: 'faro-legal',
  apply: 'build',
  generateBundle() {
    for (const fileName of LEGAL) this.emitFile({ type: 'asset', fileName, source: readFileSync(new URL(`../${fileName}`, import.meta.url)) })
  },
})

// The two import() that break a cycle of modules (api/platform.ts, api/asks.ts) are not there to split the bundle:
// Vite's notice that they do not is expected, and only those two are left out.
const CYCLE_BREAKERS = /src\/api\/(notices\/iphone|notifications)\.ts is dynamically imported by src\/api\/(platform|asks)\.ts/

// base './' so the same build loads from file:// in Electron and capacitor:// on the iPhone.
// license: the name, version and full license text of every package bundled into the interface.
// chunkSizeWarningLimit: the interface is one bundle read from disk, never downloaded; it warns if it grows past this.
export default defineConfig({
  base: './',
  plugins: [react(), legal()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    license: { fileName: 'THIRD_PARTY_LICENSES.md' },
    chunkSizeWarningLimit: 1300,
    rolldownOptions: {
      onwarn(warning, warn) {
        if (warning.code === 'INEFFECTIVE_DYNAMIC_IMPORT' && CYCLE_BREAKERS.test(warning.message)) return
        warn(warning)
      },
    },
  },
})
