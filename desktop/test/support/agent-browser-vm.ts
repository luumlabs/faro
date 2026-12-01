import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import esbuild from 'esbuild'
import { keyChar, parseKeyCombo, withoutValues } from '../../src/agent-page.ts'
import { t as tx } from '../../src/i18n/index.ts'
import { AgentOpened, assertExpectedDomain, secretHostAllowed, secretHosts, siteOf } from '../../src/agent-profile.ts'
import * as vaultHosts from '../../../shared/vault-hosts.ts'
import * as verif from '../../../shared/verification-providers.ts'
import * as liveFrame from '../../src/live-frame.ts'
import * as popup from '../../src/agent-popup.ts'
import { liveViewToken } from '../../../shared/live-view.ts'

const require = createRequire(import.meta.url)

/**
 * The production AgentBrowser class, run with fake Electron windows and a fake socket: no GUI, network or profile.
 * Page scripts go through `exec`, which each test sets on the instance; `pageScript` hands it the function and its
 * arguments instead of source, so a test can answer with canned values or run the real page function on a fake element.
 * `overrides` replaces any global the class reads (a page function among them).
 */
export function loadAgentBrowser(overrides: Record<string, unknown> = {}) {
  const file = new URL('../../src/agent-browser.ts', import.meta.url)
  const source = readFileSync(file, 'utf8')
  const classSource = source.slice(source.indexOf('export class AgentBrowser')).replace('export class AgentBrowser', 'class AgentBrowser') + '\nglobalThis.AgentBrowser = AgentBrowser'
  const js = esbuild.transformSync(classSource, { loader: 'ts', format: 'cjs' }).code

  class Contents extends EventEmitter {
    id = 1
    url = 'https://example.com/form'
    title = 'Form'
    destroyed = false
    events: any[] = []
    mainFrame: any = {
      url: 'https://example.com/form',
      origin: 'https://example.com',
      processId: 1,
      frameToken: 'main',
      frames: [],
      executeJavaScript: async () => null,
    }
    focusedFrame: any = null
    sendInputEvent(e: any) { this.events.push(e) }
    insertText(text: string) { this.events.push({ type: 'insertText', text }); return Promise.resolve() }
    setWindowOpenHandler() {}
    setBackgroundThrottling() {}
    setAudioMuted() {}
    loadURL(u: string) { this.url = u; this.mainFrame.url = u; return Promise.resolve() }
    getTitle() { return this.title }
    getURL() { return this.url }
    getZoomFactor() { return 1 }
    isLoading() { return false }
    isDestroyed() { return this.destroyed }
    close() { this.destroyed = true }
  }

  class Window extends EventEmitter {
    webContents = new Contents()
    destroyed = false
    isDestroyed() { return this.destroyed }
    isVisible() { return false }
    getContentSize() { return [1280, 900] }
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 900 } }
    setTitle() {}
    destroy() { this.destroyed = true }
  }

  class Socket extends EventEmitter {
    static OPEN = 1
    readyState = 1
    sent: any[] = []
    send(data: string) { this.sent.push(JSON.parse(data)) }
    async receive(msg: any) { for (const fn of this.listeners('message')) await fn(JSON.stringify(msg)) }
    close() { this.readyState = 3 }
  }

  const context: any = {
    BrowserWindow: Window,
    WebSocket: Socket,
    randomUUID,
    Buffer,
    Map, Set, Date, Promise, JSON, String, Number, Math, URL, Error, Boolean, RegExp, Array, Object, encodeURIComponent,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (fn: () => void) => { fn(); return { unref() {} } },
    clearTimeout: () => {},
    sleep: async () => {},
    harden: () => ({ clearStorageData: async () => {}, clearCache: async () => {}, clearAuthCache: async () => {}, clearCodeCaches: async () => {}, cookies: { flushStore: async () => {} } }),
    LEGACY_PARTITION: 'synthetic',
    MAX_WINDOWS: 6,
    IDLE_MS: 1800000,
    ROOMY_IDLE_MS: 7200000,
    tx,
    collaborationPages: new Map(),
    agentOpened: new AgentOpened(),
    ownLocalUrl: () => false,
    privateProfiles: new Set(),
    NEEDS_PAGE: new Set(),
    liveViewToken,
    ...require('../../src/remote-input.ts'),
    ...liveFrame,
    ...verif,
    ...vaultHosts,
    ...popup,
    takeChallengeResponse: () => undefined,
    withoutValues,
    holdsValue: null,
    hostOf: (raw: string) => new URL(raw).hostname.toLowerCase().replace(/^www\./, ''),
    siteOf,
    assertExpectedDomain,
    secretHosts,
    secretHostAllowed,
    parseKeyCombo,
    keyChar,
    connectionProbe: 'connectionProbe',
    clickProbe: 'clickProbe',
    clickWatch: 'clickWatch',
    clickSeen: 'clickSeen',
    jsClick: 'jsClick',
    typePrep: 'typePrep',
    multiline: 'multiline',
    typedCheck: 'typedCheck',
    setValue: 'setValue',
    pageScript: (fn: unknown, args: unknown) => ({ fn, args }),
    paintBrowserCursor() {},
    setOwnLocal: () => {},
    origins: () => ({ remember() {}, list: () => [], clear() {}, note() {} }),
    storage: () => ({ track() {}, untrack() {}, clear() {}, note() {}, baseline: async () => {} }),
    traces: () => ({ record() {}, clear() {}, note() {}, snapshot: () => ({}) }),
    tracedPages: new Set(),
    app: { getPath: () => '/datos' },
    clipboard: { read: async () => [], readText: async () => '', write: async () => {}, clear: () => {} },
    ClipboardItem: class {},
    sweepPassPackages: async () => {},
    endLeftoverWebSessions: async () => {},
    flushSoon: () => {},
    DIALOGS: '',
    STAYS: '',
    stillborn: new Set(),
    viewState: null,
    tapPoint: null,
    wheelTrack: null,
    ...overrides,
  }
  vm.runInNewContext(js, context)
  return { context, Socket }
}
