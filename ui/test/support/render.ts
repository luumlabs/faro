import { build, type Plugin } from 'esbuild'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/*
 * A real component, rendered in node (diseno-visuales.md §5.3; critica.md §10: the kit's). The `.tsx` is bundled
 * with esbuild (already the build tool of the server and the Mac app: nothing new is installed), its stylesheets are
 * empty, `import.meta.env.DEV` is false, and the parts that talk to the device or the server (api/platform.ts,
 * api/store.ts, api/asks.ts) are replaced by small stand-ins that do nothing. React and react-dom come from the
 * repository, the same copies the test itself imports, so the test's elements and the component's are one React.
 */

const ui = fileURLToPath(new URL('../../', import.meta.url))
const own = createRequire(new URL('../../package.json', import.meta.url))

/** What the device and the server are, in a test: nothing happens and nothing is asked. */
export const STAND_INS: Record<string, string> = {
  'api/platform.ts': `
    export const platform = 'web'
    export const haptic = async () => {}
    export const openExternal = async () => {}
    export const copyText = async () => true
  `,
  'api/store.ts': `
    export const useStore = (pick) => pick ? pick({}) : {}
    export const store = { get: () => ({}), set: () => {}, subscribe: () => () => {} }
  `,
  'api/asks.ts': `
    export class LooksSecret extends Error {}
    export const ask = async () => undefined
  `,
}

function standIns(stands: Record<string, string>): Plugin {
  const names = Object.keys(stands)
  return {
    name: 'stand-ins',
    setup(b) {
      // Any import that ends in one of the replaced files (whatever the relative path that reaches it).
      b.onResolve({ filter: /\/api\/(platform|store|asks|voice)(\.ts)?$/ }, (args) => {
        const hit = names.find((n) => args.path.endsWith(n) || `${args.path}.ts`.endsWith(n))
        return hit ? { path: hit, namespace: 'stand-in' } : undefined
      })
      b.onLoad({ filter: /.*/, namespace: 'stand-in' }, (args) => ({ contents: stands[args.path]!, loader: 'js' }))
      // A stylesheet draws nothing in node.
      b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }))
    },
  }
}

/**
 * The module of `file` (relative to ui/), bundled and run here: its exports. `stands` add to (or replace) the
 * stand-ins, by the end of the path they stand for.
 */
export async function load<T = Record<string, unknown>>(file: string, stands: Record<string, string> = {}): Promise<T> {
  const out = await build({
    entryPoints: [new URL(file, `file://${ui}`).pathname],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    logLevel: 'silent',
    external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/server'],
    define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{"DEV":false,"PROD":true}' },
    plugins: [standIns({ ...STAND_INS, ...stands })],
  })
  const module = { exports: {} as T }
  const run = new Function('require', 'module', 'exports', out.outputFiles[0]!.text) as (r: NodeJS.Require, m: { exports: T }, e: T) => void
  run(own, module, module.exports)
  return module.exports
}

/** An element as the HTML the browser would get first (no effects run, no events). */
export function html(element: ReactElement): string {
  return renderToStaticMarkup(element)
}
