import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IncognitoTraces, type Trace, type TraceSession } from '../src/incognito-traces.ts'
import type { CookieLike } from '../src/agent-profile.ts'

/*
 * An incognito chat is never kept, but its pages went through the agent's own browser profile (desktop/src/incognito-traces.ts):
 * when the chat ends, its cache and what the sites it visited stored there go, and the sign-ins she lent stay. The profile
 * here is a stand-in with a cookie store and a record of what was cleared.
 */

class Profile {
  list: CookieLike[] = []
  cleared: { origins?: string[]; dataTypes?: string[]; firstParty?: boolean }[] = []
  flushed = 0
  failClear = false
  failRemove = false
  failFlush = false
  /** The cookies as the tests write them. */
  get cookies() { return this.list }
  set cookies(v: CookieLike[]) { this.list = v }
  cookiesApi = {
    get: async () => [...this.list],
    remove: async (url: string, name: string) => {
      if (this.failRemove) throw new Error('synthetic cookie deletion failure')
      const host = new URL(url).hostname
      this.list = this.list.filter((c) => !(String(c.domain).replace(/^\./, '') === host && c.name === name))
    },
    flushStore: async () => {
      if (this.failFlush) throw new Error('synthetic cookie flush failure')
      this.flushed++
    },
  }
  async clearStorageData(options: { origin: string; storages: string[] }) {
    if (this.failClear) throw new Error('the profile is busy')
    this.cleared.push({ origins: [options.origin], dataTypes: options.storages.map(type => ({ indexdb: 'indexedDB', localstorage: 'localStorage', serviceworkers: 'serviceWorkers', filesystem: 'fileSystems', cachestorage: 'cacheStorage' }[type] ?? type)), firstParty: true })
  }
  async clearData(options: { origins?: string[]; dataTypes?: string[] }) {
    if (this.failClear) throw new Error('the profile is busy')
    this.cleared.push(options)
  }
}

function setup() {
  const ses = new Profile()
  const api: TraceSession = { cookies: ses.cookiesApi, clearData: (o) => ses.clearData(o), clearStorageData: o => ses.clearStorageData(o) }
  let saved: Record<string, Trace> | undefined
  const store = { load: () => saved ?? {}, save: (all: Record<string, Trace>) => { saved = JSON.parse(JSON.stringify(all)) } }
  const make = () => new IncognitoTraces(store, () => api)
  return { ses, store, make, saved: () => saved }
}

const cookie = (domain: string, name: string): CookieLike => ({ domain, name, path: '/', secure: true })

test('a chat that ends takes with it what its pages left: new sites lose cookies and storage, known ones keep their sign-in', async () => {
  const { ses, make, saved } = setup()
  ses.cookies = [cookie('.banco.example', 'session'), cookie('www.otro.example', 'ga')]
  const traces = make()
  await traces.begin('cnv_a', 'persist:agent-1')
  // The pages of the chat: her bank (a sign-in she lent), a clinic nobody knew, and a tracker the clinic loads.
  for (const url of ['https://www.banco.example/cuenta', 'https://clinica.example/resultados?id=7', 'https://tracker.example/pixel.gif', 'ftp://nada.example/', 'not a url']) traces.storage('cnv_a', 'persist:agent-1', url, false)
  traces.storage('cnv_a', 'persist:agent-1', 'https://clinica.example/otra', false)
  ses.cookies = [...ses.cookies, cookie('.clinica.example', 'sid'), cookie('app.clinica.example', 'csrf'), cookie('.tracker.example', 'uid'), cookie('.banco.example', 'nueva')]
  assert.deepEqual(traces.keys(), ['cnv_a'])
  assert.deepEqual(saved()!['persist:agent-1\ncnv_a']!.origins, ['https://www.banco.example', 'https://clinica.example', 'https://tracker.example'])
  assert.deepEqual(await traces.forget([]), ['cnv_a'])
  // Cookies of sites the profile did not know are gone (subdomains and third parties included); the bank's stay, the new one too.
  assert.deepEqual((await ses.cookiesApi.get()).map((c) => `${c.domain}:${c.name}`).sort(), ['.banco.example:nueva', '.banco.example:session', 'www.otro.example:ga'])
  assert.deepEqual(ses.cleared, [
    { origins: ['https://clinica.example'], dataTypes: ['localStorage', 'indexedDB', 'serviceWorkers', 'fileSystems', 'cacheStorage'], firstParty: true },
    { origins: ['https://tracker.example'], dataTypes: ['localStorage', 'indexedDB', 'serviceWorkers', 'fileSystems', 'cacheStorage'], firstParty: true },
    { origins: ['https://www.banco.example', 'https://clinica.example', 'https://tracker.example'], dataTypes: ['cache'], originMatchingMode: 'origin-in-all-contexts' },
  ])
  assert.ok(ses.flushed >= 1)
  // Nothing is noted any more, in memory or on disk.
  assert.deepEqual(traces.keys(), [])
  assert.deepEqual(saved(), {})
})

test('a chat that is still there is left alone, and a chat noted before a restart is cleared by the next run', async () => {
  const { ses, make } = setup()
  ses.cookies = []
  const first = make()
  await first.begin('cnv_live', 'persist:agent-1')
  await first.begin('cnv_gone', 'persist:agent-1')
  first.storage('cnv_live', 'persist:agent-1', 'https://vivo.example/', false)
  first.storage('cnv_gone', 'persist:agent-1', 'https://viejo.example/', false)
  ses.cookies = [cookie('.vivo.example', 'a'), cookie('.viejo.example', 'b')]
  // Faro quit and started again: a new object reads the notes from the file.
  const second = make()
  assert.deepEqual(second.keys().sort(), ['cnv_gone', 'cnv_live'])
  assert.deepEqual(await second.forget(['cnv_live']), ['cnv_gone'])
  assert.deepEqual((await ses.cookiesApi.get()).map((c) => c.name), ['a'])
  assert.deepEqual(second.keys(), ['cnv_live'])
})

test('the sites the profile knew are noted once, when the chat first opens a page; a later open does not take new ones for old', async () => {
  const { ses, make } = setup()
  ses.cookies = [cookie('.conocido.example', 'sid')]
  const traces = make()
  await traces.begin('cnv_b', 'persist:agent-1')
  ses.cookies = [...ses.cookies, cookie('.nuevo.example', 'sid')]
  traces.storage('cnv_b', 'persist:agent-1', 'https://nuevo.example/', false)
  await traces.begin('cnv_b', 'persist:agent-1')
  await traces.forget([])
  assert.deepEqual((await ses.cookiesApi.get()).map((c) => c.domain), ['.conocido.example'], 'the site the chat met is not mistaken for one she lent')
})

test('a sign-in she lends in another chat of the same agent while the incognito chat is open stays when that chat ends', async () => {
  const { ses, make } = setup()
  ses.cookies = []
  const traces = make()
  await traces.begin('cnv_incognito', 'persist:agent-1')
  traces.storage('cnv_incognito', 'persist:agent-1', 'https://github.com/explore', false)
  // A normal chat of the same agent (no trace of its own) goes to GitHub, and she signs in there.
  traces.seen('persist:agent-1', 'https://github.com/login')
  ses.cookies = [cookie('.github.com', 'user_session')]
  // Another agent's profile is not this one: what it visits says nothing about agent-1's sites.
  traces.seen('persist:agent-2', 'https://clinica.example/')
  traces.storage('cnv_incognito', 'persist:agent-1', 'https://clinica.example/resultados', false)
  ses.cookies = [...ses.cookies, cookie('.clinica.example', 'sid')]
  await traces.forget([])
  assert.deepEqual((await ses.cookiesApi.get()).map((c) => `${c.domain}:${c.name}`), ['.github.com:user_session'])
  // With no trace open, a visit is noted nowhere.
  traces.seen('persist:agent-1', 'https://otro.example/')
  assert.deepEqual(traces.keys(), [])
})

test('what fails to clear stays noted for the next time, and the other chats go on', async () => {
  const { ses, make } = setup()
  const traces = make()
  await traces.begin('cnv_c', 'persist:agent-1')
  await traces.begin('cnv_d', 'persist:agent-2')
  traces.storage('cnv_c', 'persist:agent-1', 'https://c.example/', false)
  traces.storage('cnv_d', 'persist:agent-2', 'https://d.example/', false)
  ses.failClear = true
  assert.deepEqual(await traces.forget([]), [])
  assert.equal(traces.cleanupIncomplete, true, 'failed storage deletion must report that private storage remains')
  assert.deepEqual(traces.keys().sort(), ['cnv_c', 'cnv_d'])
  ses.failClear = false
  assert.deepEqual((await traces.forget([])).sort(), ['cnv_c', 'cnv_d'])
  assert.deepEqual(traces.keys(), [])
  assert.equal(traces.cleanupIncomplete, false)
})

for (const failure of ['failRemove', 'failFlush'] as const) test(`a cookie ${failure} failure retains cleanup ownership and reports incompleteness until retry`, async () => {
  const { ses, make } = setup(), traces = make()
  await traces.begin('cnv_cookie_failure', 'persist:agent-cookie-failure')
  traces.storage('cnv_cookie_failure', 'persist:agent-cookie-failure', 'https://private.example', false)
  ses.cookies = [cookie('private.example', 'synthetic-private')]
  ses[failure] = true
  assert.deepEqual(await traces.forget([]), [])
  assert.equal(traces.cleanupIncomplete, true)
  assert.deepEqual(traces.keys(), ['cnv_cookie_failure'])
  ses[failure] = false
  assert.deepEqual(await traces.forget([]), ['cnv_cookie_failure'])
  assert.deepEqual(ses.cookies, [])
  assert.equal(traces.cleanupIncomplete, false)
})

test('cookieless sites used before incognito keep their storage after a restart', async () => {
  const { ProfileOrigins } = await import('../src/profile-origins.ts')
  let saved: any = {}
  const originStore = { load: () => saved, save: (x: any) => { saved = JSON.parse(JSON.stringify(x)) } }
  new ProfileOrigins(originStore).seen('persist:agent-1', 'https://app.example.com:8443/sign-in?secret=not-stored')
  const known = new ProfileOrigins(originStore), f = setup()
  const traces = new IncognitoTraces(f.store, () => ({ cookies: f.ses.cookiesApi, clearData: o => f.ses.clearData(o), clearStorageData: o => f.ses.clearStorageData(o) }), p => known.sites(p))
  await traces.begin('inc', 'persist:agent-1')
  traces.storage('inc', 'persist:agent-1', 'https://app.example.com:8443/account', false)
  traces.storage('inc', 'persist:agent-1', 'https://fresh.example/', false)
  await traces.forget([])
  assert.deepEqual(f.ses.cleared.find(x => x.origins?.includes('https://app.example.com:8443'))?.dataTypes, ['cache'])
  assert.ok(f.ses.cleared.find(x => x.origins?.includes('https://fresh.example'))?.dataTypes?.includes('indexedDB'))
  assert.equal(JSON.stringify(saved).includes('secret'), false)
})

test('all origins after the old 500 limit survive restart bookkeeping and are cleared', async () => {
  const f = setup(), traces = f.make()
  await traces.begin('long', 'persist:agent-1')
  for (let i = 0; i < 650; i++) traces.storage('long', 'persist:agent-1', `https://site-${i}.example/`, false)
  f.ses.cookies = [cookie('site-649.example', 'session')]
  await f.make().forget([])
  assert.equal(f.ses.cleared.filter(x => x.firstParty).flatMap(x => x.origins ?? []).length, 650)
  assert.deepEqual(f.ses.cookies, [])
})


test('a cookieless legacy baseline survives private pages and does not retain newly created private storage', async () => {
  const f = setup(), traces = f.make(), partition = 'persist:agent-1'
  await traces.begin('a', partition)
  traces.visited('a', 'https://legacy.example/page')
  traces.storage('a', partition, 'https://legacy.example', true)
  traces.storage('a', partition, 'https://fresh.example', false)
  // A later preload sees what this private page wrote: it must not become inherited.
  assert.equal(traces.storage('a', partition, 'https://fresh.example', true), false, 'a later preload must not promote this private origin into the non-private ledger')
  await f.make().forget([])
  assert.deepEqual(f.ses.cleared.find(c => c.origins?.includes('https://legacy.example'))?.dataTypes, ['cache'])
  assert.ok(f.ses.cleared.find(c => c.origins?.includes('https://fresh.example'))?.dataTypes?.includes('indexedDB'))
})

test('overlapping private chats share cleanup until the last one ends, across a restart', async () => {
  const f = setup(), traces = f.make(), partition = 'persist:agent-1'
  await traces.begin('a', partition)
  traces.storage('a', partition, 'https://first.private.example:8443', false)
  f.ses.cookies = [cookie('.private.example', 'session')]
  await traces.begin('b', partition)
  traces.storage('b', partition, 'https://second.private.example', false)
  assert.deepEqual(await traces.forget(['b']), ['a'])
  assert.equal(f.ses.cookies.length, 1)
  assert.equal(f.ses.cleared.length, 0)
  const restarted = f.make()
  restarted.storage('b', partition, 'https://first.private.example:8443', true)
  await restarted.forget([])
  assert.equal(f.ses.cookies.length, 0)
  const removed = f.ses.cleared.filter(c => c.dataTypes?.includes('indexedDB')).flatMap(c => c.origins ?? [])
  assert.deepEqual(removed.sort(), ['https://first.private.example:8443', 'https://second.private.example'])
})

test('a resource without a frame does not justify deleting an unobserved legacy storage origin', async () => {
  const f = setup(), traces = f.make()
  await traces.begin('a', 'persist:agent-1')
  traces.visited('a', 'https://legacy.example/image.png')
  await traces.forget([])
  assert.deepEqual(f.ses.cleared[0]?.dataTypes, ['cache'])
})


test('a failed baseline stays uncertain across a restart and reports preserved storage without becoming inherited', async () => {
  const f = setup(), first = f.make(), partition = 'persist:agent-1'
  await first.begin('a', partition)
  first.storage('a', partition, 'https://uncertain.example', null)
  const restarted = f.make()
  restarted.storage('a', partition, 'https://uncertain.example', true)
  assert.deepEqual(f.saved()![`${partition}\na`]!.known, [])
  await restarted.forget([])
  assert.equal(restarted.cleanupIncomplete, true)
  assert.deepEqual(f.ses.cleared[0]?.dataTypes, ['cache'])
  await restarted.forget([])
  assert.equal(restarted.cleanupIncomplete, false)
})


test('traces from an older version cannot prove storage was private and preserve it with an explicit incomplete result', async () => {
  const f = setup(), partition = 'persist:agent-1'
  f.store.save({ old: { key: 'old', partition, known: [], origins: ['https://legacy.example'] } })
  const upgraded = f.make()
  upgraded.storage('old', partition, 'https://legacy.example', true)
  assert.deepEqual(f.saved()!.old!.known, [], 'old private traces are not promoted to inherited')
  await upgraded.forget([])
  assert.equal(upgraded.cleanupIncomplete, true)
  assert.deepEqual(f.ses.cleared[0]?.dataTypes, ['cache'])
})


test('an explicit whole-profile wipe resets private baselines for the still-open conversation', async () => {
  const f = setup(), traces = f.make(), partition = 'persist:agent-1'
  f.ses.cookies = [cookie('lent.example', 'session')]
  await traces.begin('a', partition)
  traces.storage('a', partition, 'https://lent.example', true)
  f.ses.cookies = []
  traces.wiped(partition)
  traces.storage('a', partition, 'https://lent.example', false)
  await traces.forget([])
  assert.ok(f.ses.cleared.some(c => c.firstParty && c.origins?.includes('https://lent.example')))
})

test('a slow cookie baseline records navigation immediately and preserves ambiguous cookies without calling them inherited', async () => {
  const { ses, make, saved } = setup()
  let release!: (value: CookieLike[]) => void
  const read = ses.cookiesApi.get
  ses.cookiesApi.get = () => new Promise(r => { release = r })
  const traces = make()
  const ready = traces.begin('toggle', 'p')
  assert.equal(traces.has('toggle'), true)
  traces.storage('toggle', 'p', 'https://lent.example', false)
  traces.storage('toggle', 'p', 'https://private.example', false)
  await Promise.resolve()
  ses.cookies = [cookie('lent.example', 'old'), cookie('private.example', 'new')]
  release([...ses.cookies])
  await ready
  ses.cookiesApi.get = read
  const trace = saved()!['p\ntoggle']!
  assert.deepEqual(trace.known, [])
  assert.deepEqual(trace.cookieUncertain, ['lent.example', 'private.example'])
  assert.equal(traces.storage('toggle', 'p', 'https://private.example', true), false)
  const restarted = make()
  await restarted.forget([])
  assert.equal(restarted.cleanupIncomplete, true)
  assert.deepEqual(ses.cookies.map(c => c.name), ['old', 'new'])
  assert.ok(ses.cleared.every(c => !c.firstParty))
})

test('a wipe during a slow cookie read cannot resurrect its previous baseline', async () => {
  const { ses, make, saved } = setup()
  let release!: (value: CookieLike[]) => void
  ses.cookiesApi.get = () => new Promise(r => { release = r })
  const traces = make()
  const ready = traces.begin('toggle', 'p')
  traces.visited('toggle', 'https://old.example')
  await Promise.resolve()
  traces.wiped('p')
  release([cookie('old.example', 'old')])
  await ready
  assert.deepEqual(saved()!['p\ntoggle']!.known, [])
  assert.deepEqual(saved()!['p\ntoggle']!.origins, [])
  assert.equal(saved()!['p\ntoggle']!.cookiesPending, false)
})

test('a superseded cleanup queued behind another never erases a newly kept chat', async () => {
  const { ses, make } = setup()
  const traces = make()
  await traces.begin('old', 'p')
  traces.storage('old', 'p', 'https://old.example', false)
  let unblock!: () => void
  let started!: () => void
  const began = new Promise<void>(r => { started = r })
  const clear = ses.clearData.bind(ses)
  ses.clearData = async o => { started(); await new Promise<void>(r => { unblock = r }); await clear(o) }
  const first = traces.forget([])
  await began
  let current = true
  const stale = traces.forget([], () => current)
  await traces.begin('new', 'p')
  traces.storage('new', 'p', 'https://new.example', false)
  current = false
  unblock()
  await first; await stale
  assert.deepEqual(traces.keys(), ['new'])
})

test('a restart during cookie observation keeps uncertainty instead of inferring a lent session', async () => {
  const { ses, store, make } = setup()
  store.save({ interrupted: { key: 'private', partition: 'p', known: [], origins: ['https://private.example'], checked: ['https://private.example'], cookiesPending: true } })
  ses.cookies = [cookie('private.example', 'unknown')]
  const traces = make()
  assert.equal(traces.storage('private', 'p', 'https://private.example', true), false)
  await traces.forget([])
  assert.equal(traces.cleanupIncomplete, true)
  assert.equal(ses.cookies.length, 1)
})

test('overlapping slow baselines cannot treat an ambiguous legacy cookie as proved private', async () => {
  const { ses, make, saved } = setup()
  const releases: ((cookies: CookieLike[]) => void)[] = []
  const read = ses.cookiesApi.get
  ses.cookiesApi.get = () => new Promise(r => releases.push(r))
  const traces = make()
  const first = traces.begin('a', 'p'), second = traces.begin('b', 'p')
  traces.storage('a', 'p', 'https://legacy.example', false)
  traces.storage('b', 'p', 'https://legacy.example', false)
  await Promise.resolve()
  ses.cookies = [cookie('legacy.example', 'lent')]
  releases[0]!([...ses.cookies]); await first
  releases[1]!([...ses.cookies]); await second
  assert.deepEqual(saved()!['p\na']!.cookieUncertain, ['legacy.example'])
  assert.deepEqual(saved()!['p\nb']!.cookieUncertain, ['legacy.example'])
  ses.cookiesApi.get = read
  await traces.forget([])
  assert.equal(traces.cleanupIncomplete, true)
  assert.equal(ses.cookies.length, 1)
})

test('a cookie observation that never answers stops waiting after five seconds and a late answer cannot become a baseline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { ses, make, saved } = setup()
  let release!: (value: CookieLike[]) => void
  ses.cookiesApi.get = () => new Promise(r => { release = r })
  const traces = make()
  const ready = traces.begin('toggle', 'p')
  traces.storage('toggle', 'p', 'https://unknown.example', false)
  await Promise.resolve()
  t.mock.timers.tick(5000)
  await ready
  assert.equal(saved()!['p\ntoggle']!.unconfirmed, true)
  release([cookie('unknown.example', 'late')])
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(saved()!['p\ntoggle']!.known, [])
  await traces.forget([])
  assert.equal(traces.cleanupIncomplete, true)
  assert.deepEqual(traces.keys(), [])
})
