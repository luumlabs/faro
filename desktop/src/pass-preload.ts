import { contextBridge } from 'electron'

// Proton chooses `browser`; Electron's adapter extends only `chrome`. Preserve native permissions
// (wildcard hosts work there), and deny optional clipboard/native-messaging requests in both APIs.
if (globalThis.location?.href?.startsWith('chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde/')) {
  contextBridge.executeInMainWorld({ func: () => {
    const world = globalThis as any
    const native = world.browser, chrome = world.chrome
    if (!native || !chrome) return
    const denied = (...args: any[]) => { const cb = args.at(-1); if (typeof cb === 'function') cb(false); return Promise.resolve(false) }
    const permissions = { ...native.permissions, request: denied }
    world.browser = { ...native, tabs: chrome.tabs, windows: chrome.windows, webNavigation: chrome.webNavigation, permissions }
    if (chrome.permissions) chrome.permissions.request = denied
  } })
}
