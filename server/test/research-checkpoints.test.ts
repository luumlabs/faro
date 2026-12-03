import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Db } from '../src/db.ts'
import { exportData } from '../src/gate/privacy.ts'
import { scrub } from '../src/services/backup-scrub.ts'
import {
  saveResearchCheckpoint as save,
  readResearchCheckpoint as read,
  clearResearchCheckpoint as clear,
} from '../src/services/research-checkpoints.ts'
import { parseResearchSnapshot, ResearchJournal, type ResearchSnapshot } from '../src/tools/research-snapshot.ts'

const first: ResearchSnapshot = {
  version: 1,
  requestKey: 'a'.repeat(64),
  stage: 'discovery',
  resumed: false,
  questionCount: 1,
  hits: [],
  attempts: [],
  readings: [],
}
const marker = 'QA-checkpoint-passage-seventy'
const url = 'https://docs.example.org/paper'
const found: ResearchSnapshot = {
  ...first,
  stage: 'reading',
  hits: [{ hit: { url, title: 'Paper', snippet: marker, source: 'qa' }, questions: [0] }],
  attempts: [{ url, status: 'started' }],
  readings: [{ requestedUrl: url, url, title: 'Paper', excerpt: marker, question: 0 }],
}
const ts = new Date().toISOString()

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-checkpoint-'))
  let db = new Db(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.insert('agents', {
    id: 'writer',
    name: 'QA',
    glyph: 'q',
    color: 'blue',
    provider: 'local',
    model: 'test',
    created_at: ts,
    updated_at: ts,
  })
  const room = (id: string, incognito = false) => {
    db.insert('conversations', {
      id,
      agent_id: 'writer',
      kind: 'chat',
      incognito: Number(incognito),
      created_at: ts,
      updated_at: ts,
    })
    return id
  }
  let number = 0
  const call = (r: string, id: string, tool = 'web_search', source = 'agent', copies = 1) =>
    Number(
      db.insert('messages', {
        id: 'm' + ++number,
        conversation_id: r,
        role: 'assistant',
        source,
        created_at: ts,
        tool_calls: JSON.stringify(Array.from({ length: copies }, () => ({ id, name: tool, arguments: '{}' }))),
      }).lastInsertRowid,
    )
  const reply = (r: string, id: string) =>
    db.insert('messages', {
      id: 'm' + ++number,
      conversation_id: r,
      role: 'tool',
      source: 'tool',
      created_at: ts,
      tool_name: 'web_search',
      tool_call_id: id,
    })
  return {
    get db() {
      return db
    },
    dir,
    room,
    call,
    reply,
    reopen() {
      db.close()
      db = new Db(dir)
    },
  }
}

test('an interrupted search survives restart, respects its exact occurrence and is cleared in the receipt transaction', t => {
  const f = fixture(t)
  const a = f.room('a')
  const b = f.room('b')
  const old = f.call(a, 'repeat')
  const other = f.call(b, 'repeat')
  assert.ok(save(f.db, a, old, 'repeat', first))
  assert.ok(save(f.db, a, old, 'repeat', found))
  const newer = f.call(a, 'repeat')
  assert.ok(save(f.db, a, newer, 'repeat', first))
  assert.ok(save(f.db, b, other, 'repeat', first))
  f.reply(a, 'repeat')
  assert.equal(read(f.db, a, newer, 'repeat'), undefined)
  assert.equal(save(f.db, a, newer, 'repeat', first), false)
  assert.equal(read(f.db, a, old, 'repeat')?.readings[0]?.excerpt, marker)
  clear(f.db, b, old, 'repeat')
  f.reopen()
  assert.deepEqual(read(f.db, a, old, 'repeat'), found)
  assert.deepEqual(read(f.db, b, other, 'repeat'), first)
  assert.ok(save(f.db, a, old, 'repeat', { ...found, resumed: true }))
  assert.equal(save(f.db, a, old, 'repeat', found), false)
  assert.equal(save(f.db, a, old, 'repeat', { ...found, requestKey: 'b'.repeat(64) }), false)
  clear(f.db, a, old, 'repeat')
  clear(f.db, a, newer, 'repeat')
  assert.equal(save(f.db, a, old, 'repeat', found), false)
})

test('a private caller, duplicate call, mismatched tool or room, malformed snapshot and stale owner never persist', t => {
  const f = fixture(t)
  const a = f.room('a')
  const b = f.room('b')
  const inc = f.room('private', true)
  const seq = f.call(a, 'x')
  for (const [r, s, id] of [
    [b, seq, 'x'],
    [a, seq, 'other'],
    [inc, f.call(inc, 'x'), 'x'],
    [a, f.call(a, 'dup', 'web_search', 'agent', 2), 'dup'],
    [a, f.call(a, 'calendar', 'events'), 'calendar'],
    [a, f.call(a, 'foo', 'web_search', 'app'), 'foo'],
  ] as const)
    assert.equal(save(f.db, r, s, id, first), false)
  assert.equal(save(f.db, a, seq, 'x', found), false)
  assert.equal(save(f.db, a, seq, 'x', { ...first, rawBody: 'not allowed' }), false)
  assert.ok(save(f.db, a, seq, 'x', first))
  assert.equal(
    save(f.db, a, seq, 'x', {
      ...found,
      readings: [{ ...found.readings[0], url: 'https://docs.example.org/?token=sensitive' }],
    }),
    false,
  )
  assert.deepEqual(read(f.db, a, seq, 'x'), first)
  f.db.run("UPDATE messages SET tool_calls='[]' WHERE seq=?", seq)
  assert.equal(read(f.db, a, seq, 'x'), undefined)
  assert.equal(f.db.get('SELECT 1 FROM research_checkpoints'), undefined)
})

test('private origins revoke a task immediately; read, late save, erase, foreign keys and backups respect the boundary', t => {
  const f = fixture(t)
  const room = f.room('work')
  const source = f.room('source')
  const seq = f.call(room, 'q')
  f.db.insert('tasks', {
    id: 'routine',
    agent_id: 'writer',
    title: 'Calendar',
    instructions: 'test',
    schedule: '{}',
    conversation_id: room,
    origin_conversation_id: source,
    created_at: ts,
    updated_at: ts,
  })
  assert.ok(save(f.db, room, seq, 'q', first))
  assert.ok(save(f.db, room, seq, 'q', found))
  assert.ok(!JSON.stringify(exportData(f.db)).includes(marker))
  const copy = join(f.dir, 'sanitised.db')
  f.db.raw.prepare('VACUUM INTO ?').run(copy)
  scrub(copy)
  const checked = new DatabaseSync(copy, { readOnly: true })
  try {
    assert.equal(checked.prepare('SELECT 1 FROM research_checkpoints').get(), undefined)
  } finally {
    checked.close()
  }
  assert.ok(!readFileSync(copy).includes(marker))
  assert.ok(read(f.db, room, seq, 'q'))
  f.db.run('UPDATE conversations SET incognito=1 WHERE id=?', source)
  assert.equal(f.db.get('SELECT 1 FROM research_checkpoints'), undefined)
  assert.equal(save(f.db, room, seq, 'q', first), false)
  f.db.run('UPDATE conversations SET incognito=0 WHERE id=?', source)
  assert.equal(save(f.db, room, seq, 'q', found), false)
  const second = f.call(room, 'q2')
  assert.ok(save(f.db, room, second, 'q2', first))
  f.db.insert('memory_tombstones', { hash: 'synthetic', created_at: ts })
  assert.equal(save(f.db, room, second, 'q2', found), false)
  const third = f.call(room, 'q3')
  assert.ok(save(f.db, room, third, 'q3', first))
  f.db.run('DELETE FROM messages WHERE seq=?', third)
  assert.equal(f.db.get('SELECT 1 FROM research_checkpoints'), undefined)
  const fourth = f.call(room, 'q4')
  assert.ok(save(f.db, room, fourth, 'q4', first))
  f.db.run('DELETE FROM conversations WHERE id=?', room)
  assert.equal(f.db.get('SELECT 1 FROM research_checkpoints'), undefined)
})

test('age and per-room limits apply across restarts; an old callback cannot reopen an evicted search', t => {
  const f = fixture(t)
  const a = f.room('a')
  const b = f.room('b')
  const left = f.call(b, 'other')
  assert.ok(save(f.db, b, left, 'other', first))
  const ids = Array.from({ length: 7 }, (_, i) => {
    const id = 'c' + i
    const s = f.call(a, id)
    assert.ok(save(f.db, a, s, id, first))
    return s
  })
  assert.equal(read(f.db, a, ids[0], 'c0'), undefined)
  assert.equal(save(f.db, a, ids[0], 'c0', found), false)
  assert.ok(read(f.db, b, left, 'other'))
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM research_checkpoints')?.n, 5)
  f.db.run('UPDATE research_checkpoints SET saved_at=0 WHERE message_seq=?', left)
  f.reopen()
  assert.equal(f.db.get('SELECT 1 FROM research_checkpoints WHERE message_seq=?', left), undefined)
  f.db.run('UPDATE research_checkpoints SET saved_at=?', Date.now() + 86_400_000)
  assert.equal(read(f.db, a, ids[6], 'c6'), undefined)
})

test('delegation inherits the originating and parent scopes even in a legacy ordinary worker room', t => {
  const f = fixture(t)
  const origin = f.room('origin')
  const parentRoom = f.room('parent')
  const worker = f.room('worker')
  for (const room of [parentRoom, worker]) {
    f.db.insert('agent_threads', {
      id: 'thread-' + room,
      conversation_id: room,
      requester_agent_id: 'writer',
      worker_agent_id: 'writer',
      created_at: ts,
      updated_at: ts,
    })
  }
  for (const [key, room, from, parent] of [
    ['root', parentRoom, origin, null],
    ['child', worker, parentRoom, 'root'],
  ] as const) {
    f.db.insert('agent_tasks', {
      id: key,
      thread_id: 'thread-' + room,
      parent_id: parent,
      root_id: 'root',
      origin_conversation_id: from,
      requester_agent_id: 'writer',
      worker_agent_id: 'writer',
      title: 'Reading',
      instructions: 'Compare',
      budget_usd: 0,
      dedupe_key: key,
      created_at: ts,
      updated_at: ts,
    })
  }
  const s = f.call(worker, 'book')
  assert.ok(save(f.db, worker, s, 'book', first))
  f.db.run('UPDATE conversations SET incognito=1 WHERE id=?', origin)
  assert.equal(f.db.get('SELECT 1 FROM research_checkpoints'), undefined)
  assert.equal(save(f.db, worker, s, 'book', first), false)
  f.db.run('UPDATE conversations SET incognito=0 WHERE id=?', origin)
  const fresh = f.call(worker, 'new')
  assert.ok(save(f.db, worker, fresh, 'new', first))
  f.db.run('UPDATE agent_tasks SET bank=1 WHERE id=?', 'root')
  assert.equal(f.db.get('SELECT 1 FROM research_checkpoints'), undefined)
  assert.equal(save(f.db, worker, fresh, 'new', first), false)
})

test('across many rooms the limit is global and a completed receipt before a reused ID does not mask a new call', t => {
  const f = fixture(t)
  const room = f.room('room')
  const old = f.call(room, 'reuse')
  assert.ok(save(f.db, room, old, 'reuse', first))
  f.reply(room, 'reuse')
  const fresh = f.call(room, 'reuse')
  assert.ok(save(f.db, room, fresh, 'reuse', first))
  clear(f.db, room, old, 'reuse')
  assert.ok(read(f.db, room, fresh, 'reuse'))
  for (let i = 0; i < 68; i++) {
    const r = f.room('room-' + i)
    const s = f.call(r, 'x')
    assert.ok(save(f.db, r, s, 'x', first))
  }
  assert.equal(f.db.get('SELECT count(*) AS n FROM research_checkpoints')?.n, 64)
  assert.equal(read(f.db, room, fresh, 'reuse'), undefined)
})

test('a rolled-back receipt leaves the completed page available; a committed receipt closes it permanently', t => {
  const f = fixture(t)
  const r = f.room('room')
  const s = f.call(r, 'lookup')
  assert.ok(save(f.db, r, s, 'lookup', first))
  assert.ok(save(f.db, r, s, 'lookup', found))
  assert.throws(
    () =>
      f.db.tx(() => {
        f.reply(r, 'lookup')
        assert.equal(read(f.db, r, s, 'lookup'), undefined)
        throw new Error('fixture rollback')
      }),
    /fixture rollback/,
  )
  assert.ok(read(f.db, r, s, 'lookup'))
  f.reply(r, 'lookup')
  assert.equal(read(f.db, r, s, 'lookup'), undefined)
  assert.equal(save(f.db, r, s, 'lookup', found), false)
})

test('an empty provider result advances the checkpoint and cannot recreate it after forgetting', t => {
  const f = fixture(t)
  const room = f.room('papers')
  const seq = f.call(room, 'sources')
  const emptyProvider: ResearchSnapshot = {
    ...first,
    completed: [{ source: 'wikipedia', question: 0 }],
  }
  const emptyCommunity: ResearchSnapshot = { ...first, redditStatus: 'empty' }
  assert.ok(save(f.db, room, seq, 'sources', first))
  assert.ok(save(f.db, room, seq, 'sources', emptyProvider))
  assert.deepEqual(read(f.db, room, seq, 'sources')?.completed, emptyProvider.completed)
  f.db.insert('memory_tombstones', { hash: 'forgotten-source', created_at: ts })
  assert.equal(save(f.db, room, seq, 'sources', emptyProvider), false)
  assert.equal(save(f.db, room, seq, 'sources', emptyCommunity), false)
  assert.equal(read(f.db, room, seq, 'sources'), undefined)
})

test('a late archive response cannot undo a withdrawal, reopen a forgotten checkpoint or suppress another provider', t => {
  const f = fixture(t)
  const room = f.room('archive-recovery')
  const seq = f.call(room, 'search')
  const store = (state: ResearchSnapshot) => save(f.db, room, seq, 'search', state)
  const original = { ...first, hits: found.hits }
  const removed: ResearchSnapshot = { ...original, withdrawnReddit: ['fired1'] }
  assert.equal(store(first), true)
  assert.equal(store(original), true)
  assert.equal(store(removed), true)
  assert.equal(store(original), false)
  f.reopen()
  assert.deepEqual(read(f.db, room, seq, 'search')?.hits, found.hits)
  assert.deepEqual(read(f.db, room, seq, 'search')?.withdrawnReddit, ['fired1'])
  assert.equal(store({...removed, resumed:true, withdrawnReddit:['fired2']}), false)
  assert.equal(store({...removed, resumed:true, withdrawnReddit:['fired1', 'fired2']}), true)
  clear(f.db, room, seq, 'search')
  assert.equal(store({...first, withdrawnReddit:['fired1']}), false)
  assert.equal(read(f.db, room, seq, 'search'), undefined)
})

test('a comment withdrawal survives reopening SQLite and cannot erase a sibling or be reversed by a late callback', t => {
  const f = fixture(t)
  const room = f.room('comment-room')
  const seq = f.call(room, 'lookup')
  const persist = (s: ResearchSnapshot) => save(f.db, room, seq, 'lookup', s)
  assert.ok(persist(first))
  const thread = 'https://www.reddit.com/r/pottery/comments/abc123/'
  const hit = {url:thread, title:'Ceramic glaze', snippet:'Post record', source:'reddit', redditEvidence:'archive' as const}
  const sibling = {...hit, url:thread + 'glaze/sibling/', snippet:'Valid reply'}
  const archived = {...hit, url:thread + 'glaze/retired/', snippet:'Previous text'}
  const before: ResearchSnapshot = {...first, hits:[hit, sibling, archived].map(hit => ({hit, questions:[0]}))}
  assert.ok(persist(before))
  const after = {...before, withdrawnReddit:['abc123/retired'], hits:before.hits.slice(0,2)}
  assert.ok(persist(after))
  f.reopen()
  assert.deepEqual(read(f.db, room, seq, 'lookup')?.hits.map(row => row.hit.url), [thread,sibling.url])
  assert.equal(persist(before), false)
  const alias = {...archived, url:thread + 'different-slug/retired/'}
  assert.equal(persist({...after, hits:[...after.hits, {hit:alias, questions:[0]}]}), false)
})

test('a verified documentation reading survives discovery and is retained only while its source is selected', () => {
  let latest: ResearchSnapshot = first
  const journal = new ResearchJournal(first.requestKey, 1, snapshot => { latest = snapshot })
  const hit = { ...found.hits[0]!.hit, source: 'official-docs:mdn' }
  journal.remember([hit], 0)
  journal.attempt(hit.url)
  journal.read(hit.url, found.readings[0]!, 0)
  assert.deepEqual(parseResearchSnapshot(latest)?.readings, found.readings)
  assert.equal(parseResearchSnapshot({ ...latest, hits: found.hits }), undefined)
  journal.ranked([], () => [], 'empty')
  assert.deepEqual(parseResearchSnapshot(latest)?.readings, [])
  assert.deepEqual(latest.attempts, [])
})
