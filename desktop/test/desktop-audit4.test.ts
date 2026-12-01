import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { createRequire, registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'
import { transformSync } from 'esbuild'
import { UpdateError, type UpdateErrorCode } from '../src/update-core.ts'
import { updateFailure } from '../src/update-error-text.ts'
import { setLanguage, t } from '../src/i18n/index.ts'

const require = createRequire(import.meta.url)
const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')

function nodeFixture(env: Record<string, string>, versions: Record<string, string>, packaged = false) {
  const calls: string[] = []
  const result = { exports: {} as any }
  const paths = transformSync(source('paths.ts'), { loader: 'ts', format: 'cjs' }).code
  runInNewContext(paths, {
    module: result, exports: result.exports, __dirname: '/fixture/desktop/build',
    process: { env, resourcesPath: '/fixture/Faro.app/Contents/Resources' },
    require(name: string) {
      if (name === 'electron') return { app: { isPackaged: packaged } }
      if (name === 'node:fs') return { existsSync: (p: string) => Object.hasOwn(versions, p) }
      if (name === 'node:os') return { homedir: () => '/fixture/home' }
      if (name === 'node:child_process') return { execFileSync: (p: string, args: string[]) => {
        calls.push(p)
        if (p === '/bin/zsh') return args.at(-1) === 'command -v node' ? '/old/node' : '/old'
        return versions[p] ?? ''
      } }
      if (name.includes('i18n/')) return { t }
      return require(name)
    },
  })
  return { ...result.exports, calls }
}

test('C032: npm’s nvm/fnm Node wins over a login shell, and old candidates are skipped', () => {
  const npm = nodeFixture({ npm_node_execpath: '/nvm/node', PATH: '/old:/current' }, { '/nvm/node': '26.13.0', '/old/node': '22.0.0', '/current/node': '26.13.0' })
  assert.equal(npm.findNode(), '/nvm/node')
  assert.deepEqual(npm.calls, ['/nvm/node'])
  const path = nodeFixture({ PATH: '/old:/current' }, { '/old/node': '22.0.0', '/current/node': '26.13.0' })
  assert.equal(path.findNode(), '/current/node')
  assert.ok(!path.calls.includes('/bin/zsh'))
  assert.equal(path.loginPath().split(':')[0], '/old', 'the invoking terminal retains PATH priority')
  assert.throws(() => nodeFixture({ FARO_NODE: '/old/node' }, { '/old/node': '22.0.0' }).findNode(), /26/)
  assert.throws(() => nodeFixture({ PATH: '/old' }, { '/old/node': '22.0.0' }).findNode(), /26/)
  const packaged = nodeFixture({ FARO_NODE: '/evil/node', npm_node_execpath: '/evil/node' }, { '/fixture/Faro.app/Contents/Resources/node/bin/node': '26.13.0' }, true)
  assert.equal(packaged.findNode(), '/fixture/Faro.app/Contents/Resources/node/bin/node')
  assert.deepEqual(packaged.calls, [], 'the packaged app never executes an outside candidate')
})

test('C118: all update error codes have localized public text, with raw diagnostics kept out', () => {
  const codes: UpdateErrorCode[] = ['private', 'offline', 'rateLimited', 'http', 'noKey', 'signature', 'manifest', 'downgrade', 'system', 'corrupt', 'verify', 'signer', 'unsigned', 'disk', 'readOnly', 'translocated', 'install', 'start', 'dev', 'unknown']
  for (const code of codes) {
    setLanguage('en')
    const english = updateFailure(new UpdateError(code, 'FAKE_RAW_DIAGNOSTIC'), '0.2.0')
    setLanguage('es')
    const spanish = updateFailure(new UpdateError(code, 'FAKE_RAW_DIAGNOSTIC'), '0.2.0')
    assert.equal(english.code, code)
    assert.equal(english.version, '0.2.0')
    assert.notEqual(english.message, spanish.message, code)
    assert.doesNotMatch(english.message, /FAKE_RAW|updater\./)
  }
  assert.equal(updateFailure(new Error('FAKE_RAW_DIAGNOSTIC')).code, 'unknown')
  assert.doesNotMatch(updateFailure(new Error('FAKE_RAW_DIAGNOSTIC')).message, /FAKE_RAW/)
})

test('C096/C137: the real tray handlers track external login changes and keep the Dock’s combined count', () => {
  const main = source('main.ts')
  const handler = main.match(/function refreshTray\(\) \{[\s\S]*?\n\}/)![0]
  let login = false, badge = '', menu: any[] = []
  const noop = () => undefined
  const context: any = { attention: 1, unseen: 3, paused: false, updateOffer: undefined, quickPreferred: undefined,
    process: { platform: 'darwin' }, tx: (key: string) => key, needsYou: String, unseenText: String,
    toMain: noop, showWindow: noop, showQuick: noop, togglePause: noop, quitDeliberately: noop, openUpdates: noop,
    Menu: { buildFromTemplate: (template: any[]) => { menu = template; return template } },
    tray: { setTitle: noop, setToolTip: noop, setContextMenu: noop },
    app: { setBadgeCount: (n: number) => { badge = n ? String(n) : '' }, dock: { setBadge: (s: string) => { badge = s } },
      getLoginItemSettings: () => ({ openAtLogin: login }), setLoginItemSettings: (o: { openAtLogin: boolean }) => { login = o.openAtLogin } },
  }
  runInNewContext(transformSync(handler + '\nglobalThis.refresh = refreshTray', { loader: 'ts' }).code, context)
  context.refresh()
  assert.equal(badge, '3')
  const checkbox = menu.find((item) => item.type === 'checkbox')
  assert.equal(checkbox.checked, false)
  login = true // Ajustes or the first-run default changed the actual setting after this menu was built.
  checkbox.click({ checked: true })
  assert.equal(login, false)
  assert.equal(menu.find((item) => item.type === 'checkbox').checked, false)
  context.attention = 0
  context.refresh()
  assert.equal(badge, '3', 'unseen notices survive a cleared approval and Dock refresh')
})

test('the native poll clears a stale triple-digit badge with the window closed, even if an old response arrives later', async () => {
  const handler = source('main.ts').match(/async function refreshAttention\(\): Promise<number> \{[\s\S]*?\n\}/)![0]
  const replies: ((value: unknown) => void)[] = []
  const badges: number[] = []
  const context: any = { attentionPoll: 0, attention: 0, unseen: 105,
    server: { call: (method: string, path: string) => {
      assert.equal(method, 'GET')
      assert.equal(path, '/api/notifications/summary')
      return new Promise(resolve => replies.push(resolve))
    } },
    refreshTray: () => badges.push(context.unseen),
  }
  runInNewContext(transformSync(handler + '\nglobalThis.poll = refreshAttention', { loader: 'ts' }).code, context)
  const old = context.poll()
  const current = context.poll()
  replies[1]!({ approvals: [], badge: 0 })
  assert.equal(await current, 0)
  replies[0]!({ approvals: [{ id: 'old' }], badge: 105 })
  await old
  assert.deepEqual(badges, [0])
  const live = context.poll()
  replies[2]!({ approvals: [{ id: 'pending' }], badge: 3 })
  assert.equal(await live, 1)
  assert.deepEqual(badges, [0, 3])
})

test('a late window cannot restore an obsolete Dock or menu-bar count after the native server has cleared it', async () => {
  const main = source('main.ts')
  const ipc = (channel: string) => {
    const start = main.indexOf(`  ipcMain.on('faro:${channel}',`)
    assert.ok(start >= 0)
    return main.slice(start, main.indexOf('\n  })', start) + 5)
  }
  const helpers = ['refreshAttentionSoon', 'refreshAttention'].map(name =>
    main.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\)[^{]*\\{[\\s\\S]*?\\n\\}`))![0],
  )
  const handlers = new Map<string, (sender: unknown, data: unknown) => void>()
  const timers: (() => void)[] = []
  const counts: number[] = []
  let reads = 0
  let current = { approvals: [] as object[], badge: 0 }
  const context: any = { attentionPoll: 0, attentionTimer: undefined, attention: 0, unseen: 104, shellState: {},
    buildMenu() {}, isAppWindow: (sender: unknown) => sender === 'main',
    ipcMain: { on: (key: string, cb: (sender: unknown, data: unknown) => void) => handlers.set(key, cb) },
    setTimeout: (cb: () => void) => { timers.push(cb); return 1 },
    server: { call: async () => { reads++; return current } },
    refreshTray: () => counts.push(Math.max(context.attention, context.unseen)),
  }
  runInNewContext(transformSync([...helpers, ipc('badge'), ipc('shellState'), 'globalThis.poll = refreshAttention'].join('\n'), { loader: 'ts' }).code, context)
  await context.poll()
  assert.deepEqual(counts, [0])
  for (let i = 0; i < 12; i++) {
    handlers.get('faro:badge')!('main', 105)
    handlers.get('faro:shellState')!('main', { attention: 100 })
  }
  assert.deepEqual(counts, [0], 'obsolete window snapshots must never be drawn')
  assert.equal(timers.length, 1, 'overlapping hints share one server read')
  timers.shift()!()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(counts, [0])
  assert.equal(reads, 2)
  current = { approvals: Array.from({ length: 100 }, () => ({})), badge: 105 }
  handlers.get('faro:badge')!('other', 105)
  assert.equal(timers.length, 0)
  handlers.get('faro:badge')!('main', 105)
  timers.shift()!()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(counts, [0, 105], 'a real three-digit count remains visible')
})

const hooks = registerHooks({ resolve(specifier, context, next) {
  if ((context.parentURL ?? '').includes('/desktop/src/') && specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { MacNotices } = await import('../src/notifications.ts')
after(() => { hooks.deregister(); setLanguage('es') })

test('C136: stopping notices while a socket is dialing consumes its late connection error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-notices-dial-'))
  let deliver!: (value: any) => void
  const socket = Object.assign(new EventEmitter(), { terminated: 0, terminate(this: EventEmitter & { terminated: number }) { this.terminated++; this.emit('error', new Error('closed before connection established')) } })
  const notices = new MacNotices({ electron: { Notification: { isSupported: () => false }, powerMonitor: { on() {}, getSystemIdleTime: () => 0 } } as any,
    dial: () => new Promise((resolve) => { deliver = resolve }), call: async () => ({}), ready: () => true, token: () => 'FAKE',
    window: () => undefined, pageReady: () => false, reveal() {}, command() {}, proof: () => '', dataDir: dir, log() {} })
  try {
    const pending = (notices as any).connect()
    notices.stop()
    deliver(socket)
    await pending
    assert.equal(socket.terminated, 1)
  } finally {
    notices.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
