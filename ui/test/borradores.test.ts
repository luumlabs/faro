import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createDrafts, DRAFT_LIMIT, DRAFT_TTL_MS, type DraftStorage } from '../src/api/drafts.ts'

/*
 * «Donde lo dejaste» (src/api/drafts.ts): what she was writing in a conversation waits for her when she comes back.
 * At most 50 drafts, none older than 30 days, never an incognito one, debounced writes that a read already sees.
 */

function memoryStorage(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size
    },
  }
}

function setup(start = Date.UTC(2026, 10, 4, 9)) {
  const s = memoryStorage()
  let t = start
  const d = createDrafts({ storage: () => s, now: () => t, debounceMs: 300 })
  return { s, d, tick: (ms: number) => (t += ms) }
}

test('a draft comes back, and a read sees it before the debounce writes it', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { s, d } = setup()
    d.writeDraft('c1', false, 'half-written thought')
    assert.equal(d.readDraft('c1'), 'half-written thought')
    assert.equal(s.map.size, 0)
    mock.timers.tick(299)
    assert.equal(s.map.size, 0)
    mock.timers.tick(1)
    assert.equal(s.map.size, 1)
    assert.ok(s.map.has('faro.draft.c1'))
    assert.equal(d.readDraft('c1'), 'half-written thought')
  } finally {
    mock.timers.reset()
  }
})

test('typing restarts the debounce: only the last words are written', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { s, d } = setup()
    d.writeDraft('c1', false, 'h')
    mock.timers.tick(200)
    d.writeDraft('c1', false, 'he')
    mock.timers.tick(200)
    assert.equal(s.map.size, 0)
    mock.timers.tick(100)
    assert.equal(JSON.parse(s.map.get('faro.draft.c1')!).t, 'he')
  } finally {
    mock.timers.reset()
  }
})

test('empty words delete the draft; clearDraft forgets it at once, pending words included', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { s, d } = setup()
    d.writeDraft('c1', false, 'hello')
    d.flushDrafts()
    assert.equal(s.map.size, 1)
    d.writeDraft('c1', false, '   ')
    mock.timers.tick(300)
    assert.equal(s.map.size, 0)
    assert.equal(d.readDraft('c1'), '')

    d.writeDraft('c2', false, 'about to send')
    d.clearDraft('c2')
    mock.timers.tick(1000)
    assert.equal(d.readDraft('c2'), '')
    assert.equal(s.map.size, 0)
  } finally {
    mock.timers.reset()
  }
})

test('an incognito chat keeps nothing, and reads nothing', () => {
  const { s, d } = setup()
  d.writeDraft('secret', true, 'nobody should keep this')
  d.flushDrafts()
  assert.equal(s.map.size, 0)
  assert.equal(d.readDraft('secret', true), '')
  // Even if something were there under that key, an incognito read does not show it.
  s.setItem('faro.draft.secret', JSON.stringify({ t: 'old', at: Date.UTC(2026, 10, 4, 9) }))
  assert.equal(d.readDraft('secret', true), '')
})

test('no key, no draft', () => {
  const { s, d } = setup()
  d.writeDraft(undefined, false, 'x')
  d.writeDraft('', false, 'x')
  d.flushDrafts()
  assert.equal(s.map.size, 0)
  assert.equal(d.readDraft(undefined), '')
  d.clearDraft(null)
})

test('a draft older than 30 days is gone', () => {
  const { s, d, tick } = setup()
  d.writeDraft('c1', false, 'from last month')
  d.flushDrafts()
  tick(DRAFT_TTL_MS - 1000)
  assert.equal(d.readDraft('c1'), 'from last month')
  tick(2000)
  assert.equal(d.readDraft('c1'), '')
  assert.equal(s.map.size, 0)
})

test('the first read sweeps old drafts and anything unreadable', () => {
  const s = memoryStorage()
  const now = Date.UTC(2026, 10, 4, 9)
  s.setItem('faro.draft.old', JSON.stringify({ t: 'old', at: now - DRAFT_TTL_MS - 1 }))
  s.setItem('faro.draft.bad', '{not json')
  s.setItem('faro.draft.fresh', JSON.stringify({ t: 'fresh', at: now - 1000 }))
  s.setItem('faro.sidebarHidden', '1')
  const d = createDrafts({ storage: () => s, now: () => now })
  assert.equal(d.readDraft('fresh'), 'fresh')
  assert.deepEqual([...s.map.keys()].sort(), ['faro.draft.fresh', 'faro.sidebarHidden'])
})

test(`at most ${DRAFT_LIMIT} drafts: the oldest go first, other keys are never touched`, () => {
  const { s, d, tick } = setup()
  s.setItem('faro.sidebarHidden', '1')
  for (let i = 0; i < DRAFT_LIMIT + 5; i++) {
    d.writeDraft(`c${i}`, false, `draft ${i}`)
    d.flushDrafts()
    tick(1000)
  }
  const drafts = [...s.map.keys()].filter((k) => k.startsWith('faro.draft.'))
  assert.equal(drafts.length, DRAFT_LIMIT)
  for (let i = 0; i < 5; i++) assert.equal(d.readDraft(`c${i}`), '')
  assert.equal(d.readDraft(`c${DRAFT_LIMIT + 4}`), `draft ${DRAFT_LIMIT + 4}`)
  assert.equal(s.getItem('faro.sidebarHidden'), '1')
})

test('with no storage (or a broken one) drafts still live for the session', () => {
  const d = createDrafts({ storage: () => null })
  d.writeDraft('c1', false, 'still here')
  d.flushDrafts()
  assert.equal(d.readDraft('c1'), 'still here')

  const broken = createDrafts({
    storage: () => {
      throw new Error('SecurityError')
    },
  })
  broken.writeDraft('c1', false, 'still here')
  broken.flushDrafts()
  assert.equal(broken.readDraft('c1'), 'still here')

  const full = memoryStorage()
  full.setItem = () => {
    throw new Error('QuotaExceededError')
  }
  const f = createDrafts({ storage: () => full })
  f.writeDraft('c1', false, 'kept in memory')
  f.flushDrafts()
  assert.equal(f.readDraft('c1'), 'kept in memory')
  f.clearDraft('c1')
  assert.equal(f.readDraft('c1'), '')
})

test('«Borrar todo» leaves no draft: not on the disk, not in memory, not the private-conversations list', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { s, d } = setup()
    d.writeDraft('c1', false, 'el médico confirmó que')
    mock.timers.tick(300)
    d.writeDraft('c2', false, 'todavía sin guardar')
    d.setBlockedConversations(['c3'])
    s.map.set('otra.clave', 'no es un borrador')
    assert.ok([...s.map.keys()].some((k) => k.startsWith('faro.draft.')))
    d.clearAllDrafts()
    mock.timers.tick(1000)
    assert.deepEqual([...s.map.keys()], ['otra.clave'])
    assert.equal(d.readDraft('c1'), '')
    assert.equal(d.readDraft('c2'), '')
    assert.deepEqual(d.blockedConversations(), [])
  } finally {
    mock.timers.reset()
  }
})

test('the words of a message that did not go wait in the draft until it is sent or taken away (A210)', () => {
  const { s, d } = setup()
  d.keepUnsent('c1', false, 'a long message')
  assert.equal(s.map.size, 1, 'written at once, not after the debounce')
  assert.equal(d.readDraft('c1'), 'a long message')
  // Sent after all (or «Quitar»): they leave, but only if they are still the draft.
  d.releaseUnsent('c1', 'other words')
  assert.equal(d.readDraft('c1'), 'a long message')
  d.releaseUnsent('c1', 'a long message')
  assert.equal(d.readDraft('c1'), '')
  assert.equal(s.map.size, 0)
})

test('keeping an unsent message never overwrites what she has written since, nor keeps a secret, an incognito or a private chat', () => {
  const { s, d } = setup()
  d.writeDraft('c1', false, 'newer words')
  d.keepUnsent('c1', false, 'older failed message')
  assert.equal(d.readDraft('c1'), 'newer words')
  d.keepUnsent('c2', true, 'incognito')
  d.keepUnsent('c3', false, 'password: hunter2 for example.com')
  d.keepUnsent('c4', false, '   ')
  d.setBlockedConversations(['c5'])
  d.keepUnsent('c5', false, 'private')
  assert.equal(d.readDraft('c2'), '')
  assert.equal(d.readDraft('c4'), '')
  assert.equal(d.readDraft('c5'), '')
  assert.equal([...s.map.keys()].filter((k) => k !== 'faro.draft.c1' && k !== 'faro.drafts.private-conversations').length, 0)
})

test('the app keeps the failed bubble\'s words, and lets them go when it is sent or removed', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
  assert.match(read('../src/views/Faro.tsx'), /rememberUnsent\([^\n]+\n[^\n]+\n\s+keepUnsent\(scopeId, !!conversation\?\.incognito, payload\.text, id, requestId\)/)
  const store = read('../src/api/store.ts')
  assert.match(store, /releaseUnsent\(conversationId, payload\.text, requestId\)/)
  assert.match(store, /releaseUnsent\(conversationId, gone\.content, gone\.requestId\)/)
})

test("drafts never persist dotted, symbol-prefixed, unspaced, or clause-separated secrets even with a trailing period", () => {
  const { s, d } = setup()
  for (const text of [
    "mi contraseña es la.casa.",
    "contraseña: #Gato2024.",
    "clave del wifi:casa1234.",
    "password recovery: abcd-efgh-ijkl-mnop.",
    "La contraseña de Gmail y Drive es Gato2024.",
  ]) {
    d.writeDraft("c-secret", false, text)
    d.flushDrafts()
    assert.equal(d.readDraft("c-secret"), "", text)
    assert.equal(s.map.size, 0, text)
  }
})

test('the unified editor and a focused branch keep distinct words across routing and reload', () => {
  const { s, d } = setup()
  d.writeDraft('branch', false, 'only inside the branch')
  d.writeDraft('trunk:main', false, 'only in the trunk', 'branch')
  d.flushDrafts()
  const next = createDrafts({ storage: () => s, now: () => Date.UTC(2026, 10, 4, 9) })
  assert.equal(next.readDraft('branch'), 'only inside the branch')
  assert.equal(next.readDraft('trunk:main', false, 'another-branch'), 'only in the trunk')
  next.setBlockedConversations(['branch'])
  assert.equal(next.readDraft('trunk:main'), '')
  assert.equal(next.readDraft('branch'), '')
  next.writeDraft('trunk:main', false, 'private input', 'branch')
  next.flushDrafts()
  assert.equal(next.readDraft('trunk:main'), '')
  next.writeDraft('trunk:main', false, 'pending', 'another-branch')
  next.forgetConversationDrafts('another-branch')
  next.flushDrafts()
  assert.equal(next.readDraft('trunk:main'), '')
})

test('the canonical legacy draft migrates once and acknowledgements belong to their original send', () => {
  const { d } = setup()
  d.writeDraft('root', false, 'previous draft')
  d.writeDraft('branch', false, 'focused draft')
  assert.ok(d.migrateTrunkDraft('root', 'trunk:main', 'root'))
  assert.equal(d.readDraft('root'), '')
  assert.equal(d.readDraft('trunk:main'), 'previous draft')
  assert.equal(d.readDraft('branch'), 'focused draft')
  d.clearDraft('trunk:main')
  d.clearDraft('branch')
  d.keepUnsent('trunk:main', false, 'same text', 'branch', 'one')
  d.keepUnsent('branch', false, 'same text', 'branch', 'two')
  d.releaseUnsent('branch', 'same text', 'two')
  assert.equal(d.readDraft('trunk:main'), 'same text')
  assert.equal(d.readDraft('branch'), '')
  d.writeDraft('trunk:main', false, 'same text', 'branch')
  d.flushDrafts()
  d.releaseUnsent('branch', 'same text', 'one')
  assert.equal(d.readDraft('trunk:main'), 'same text')
})

test('returning to a draft restores the selected UTF-16 range and direction only for those same words', () => {
  const { s, d } = setup()
  const text = 'Dos líneas\nVioletas 🌱.'
  const mark = { start: text.indexOf('Violetas'), end: text.length, direction: 'backward' } as const
  d.writeDraft('trunk', false, text, 'origin')
  d.selectDraft('trunk', false, 'origin', text, mark)
  assert.deepEqual(d.readEntry('trunk', false, 'origin')?.selection, mark)
  d.flushDrafts()
  const next = createDrafts({ storage: () => s, now: () => Date.UTC(2026, 10, 4, 9) })
  assert.deepEqual(next.readEntry('trunk', false, 'origin')?.selection, mark)
  next.selectDraft('trunk', false, 'origin', 'other text', { start: 0, end: 0, direction: 'none' })
  assert.deepEqual(next.readEntry('trunk', false, 'origin')?.selection, mark)
  assert.equal(next.readEntry('trunk', true, 'origin'), undefined)
  next.writeDraft('trunk', false, 'Edited words', 'origin')
  assert.equal(next.readEntry('trunk', false, 'origin')?.selection, undefined)
  next.forgetConversationDrafts('origin')
  assert.equal(next.readEntry('trunk', false, 'origin'), undefined)
})

test('selecting an unsent draft preserves its delivery receipt and rejects broken ranges', () => {
  const { d } = setup()
  const words = 'Ficha para el taller'
  d.keepUnsent('trunk', false, words, 'owner', 'retry')
  d.selectDraft('trunk', false, 'owner', words, { start: 3, end: 238, direction: 'forward' })
  assert.equal(d.readEntry('trunk', false, 'owner')?.selection, undefined)
  d.selectDraft('trunk', false, 'owner', words, { start: 0, end: 5, direction: 'forward' })
  assert.equal(d.readEntry('trunk', false, 'owner')?.unsent, 'retry')
  d.releaseUnsent('owner', words, 'retry')
  assert.equal(d.readEntry('trunk', false, 'owner'), undefined)
})

test('moving the caret in one saved draft does not read drafts from other rooms', () => {
  const { s, d } = setup()
  for (let i = 0; i < 15; i++) d.writeDraft('room' + i, false, 'Muestras de pigmentos.')
  d.flushDrafts()
  d.readDraft('room0')
  const reads: string[] = []
  const get = s.getItem.bind(s)
  s.getItem = key => { reads.push(key); return get(key) }
  for (let i = 0; i < 10; i++) d.selectDraft('room0', false, 'room0', 'Muestras de pigmentos.', { start: i, end: i, direction: 'none' })
  assert.deepEqual([...new Set(reads.filter(key => key.startsWith('faro.draft.')))], ['faro.draft.room0'])
})
