import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as profile from '../../src/agent-profile.ts'
import { ProfileOrigins } from '../../src/profile-origins.ts'
import { IncognitoTraces, type Trace, type TraceSession } from '../../src/incognito-traces.ts'
import type { BrowserStorage } from '../../src/browser-storage.ts'

/** Real storage/tracing helpers for tests that extract AgentBrowser without its module-level dependencies. */
export function browserStorageFixture(open?: (partition: string) => TraceSession) {
  const storageIpc = new EventEmitter()
  let probeId = 0
  const module = { exports: {} as { BrowserStorage: typeof BrowserStorage } }
  const source = readFileSync(new URL('../../src/browser-storage.ts', import.meta.url), 'utf8')
  // Electron's IPC and quota target are synthetic. In particular, nothing loads the Electron runtime or a profile.
  runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, URL, console, setTimeout, clearTimeout,
    require: (name: string) => {
      if (name === './agent-profile') return profile
      if (name === 'electron') return {
        ipcMain: storageIpc,
        WebContentsView: class {
          webContents = {
            id: --probeId, loadURL: async () => {},
            debugger: { attach() {}, sendCommand: async () => ({ usage: 0 }) },
          }
        },
      }
      throw new Error(`Unexpected storage fixture import: ${name}`)
    },
  })
  const session: TraceSession = {
    cookies: { get: async () => [], remove: async () => {}, flushStore: async () => {} },
    clearData: async () => {}, clearStorageData: async () => {},
  }
  const profileOrigins = new ProfileOrigins({ load: () => ({}), save() {} })
  let traceData: Record<string, Trace> = {}
  const tracing = new IncognitoTraces({ load: () => traceData, save: all => { traceData = JSON.parse(JSON.stringify(all)) } },
    partition => open ? open(partition) : session, partition => profileOrigins.sites(partition))
  const storageBaseline = new module.exports.BrowserStorage({
    checked: (partition, origin) => tracing.checked(partition, origin),
    normal: (partition, origin) => { profileOrigins.seen(partition, origin); tracing.seen(partition, origin) },
    private: (chat, partition, origin, inherited) => {
      if (tracing.storage(chat, partition, origin, inherited)) profileOrigins.seen(partition, origin)
    },
  })
  const tracedPages = new Map<number, string>()
  return {
    storageIpc, storageBaseline, profileOrigins, tracing, tracedPages, session,
    get traceData() { return traceData },
    globals: { storage: () => storageBaseline, traces: () => tracing, origins: () => profileOrigins, tracedPages },
  }
}
