// --test-force-exit can terminate a child while its test module is still awaiting an import. Keep its protection
// against leaked handles, but never let an incompletely evaluated test file report a successful exit.
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { realpathSync, writeSync } from 'node:fs'

if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.argv[1]) {
  const target = pathToFileURL(realpathSync(process.argv[1])).href
  const key = 'faro.test.moduleCompleted'
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context)
      if (url !== target || result.source == null) return result
      const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8')
      return { ...result, source: `${source}\n;globalThis[Symbol.for(${JSON.stringify(key)})] = true;\n` }
    },
  })
  process.on('exit', () => {
    if (globalThis[Symbol.for(key)] === true) return
    writeSync(2, `Test file did not finish loading: ${process.argv[1]}\nMove top-level awaited imports before the first test registration.\n`)
    process.exitCode = 1
  })
}
