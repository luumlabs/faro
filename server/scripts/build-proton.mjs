import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { stripContacts } from './clean-package-metadata.mjs'

const result = await build({
  entryPoints: ['mcp/proton/src/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'mcp/proton/dist/index.mjs',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  metafile: true,
  plugins: [{
    name: 'runtime-package-metadata',
    setup(build) {
      build.onLoad({ filter: /[/\\]node_modules[/\\].*[/\\]package\.json$/ }, async ({ path }) => {
        const manifest = JSON.parse(await readFile(path, 'utf8'))
        stripContacts(manifest)
        return { contents: JSON.stringify(manifest), loader: 'json' }
      })
    },
  }],
})
await mkdir('build', { recursive: true })
await writeFile('build/meta-proton.json', JSON.stringify(result.metafile))
