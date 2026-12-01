import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkOutboundUrl, codeHost, compactText, hostFromOutside, keptLimits, keptNow, knownSite, personGave, urlOrigin } from '../src/tools/provenance.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Db } from '../src/db.ts'

/*
 * A conversation too long to keep whole (keptLimits.chatText) is kept in a compact form: the person's words whole, the
 * rest cut down to the runs of text a check can find something in (tools/provenance.ts compactText). This must never
 * change an answer: the tests here ask the same questions of a conversation read whole at every check, kept whole, kept
 * compact and too long even for that, over many generated conversations that are as hostile to the cut as text gets
 * (addresses glued to words, brackets, quotes, «→ /k/» links, page lines, case folding, unicode hosts, paths with spaces),
 * and the existing cases of the provenance tests are run again with every chat compact.
 */

/** A small seeded generator: the same conversations on every run, and a failing one can be reproduced from its seed. */
function random(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!
  return { next, int, pick, chance: (p: number) => next() < p }
}

const HOSTS = ['tienda.example', 'www.tienda.example', 'Tienda.Example', 'otra.example', 'banco.example.com', 'café.example', 'sub.otra.example', 'x.co', 'chat.example.org', 'web.chat.example', 'user.github.io', 'ΣΑΣ.example', 'a.ας', 'localhost:3000', 'tienda.example:8443']
const PATHS = ['', '/', '/pedido/123', '/pedido/999?d=x', '/c?d=Lupe-cumple', '/k/', '/a/', '/ruta/larga', '/wiki/Faro_(Alejandría)', '/a%20b/cc', '/a%20b', '/pedido%20nuevo/x', '/ñandú/café', '/q?x=1#frag', '/reset/abc123def', '/Lupe', '/u/0/mail/filters', '/x', "/it's/ok", '/a%22b/zz', '/r/ClaudeAI/comments/abc123/']
const GAPS = [' ', ' ', ' ', '\n', ', ', '. ', ' (', ') ', '"', "'", '«', '» ', ' — ', '\t', '<', '>', '[', ']', '{', '}', '`', ' ¡', ' ', '\r\n', ' ']
const WORDS = ["a.ΑΣ.'x", "a.ΑΣ.'", 'hola', 'mira', 'Σίσυφος', 'İstanbul', 'ΑΣ', 'Kelvin', 'ſ', 'abc.def', 'a.b', '3.5', '10:30', '12/03', 'sí.', 'no?', '#tag', '→', '→ /k/', '→ /pedido/123', 'Ahora', 'en:', 'Ahora en:', 'ñandú']

function atom(r: ReturnType<typeof random>): string {
  const host = r.pick(HOSTS)
  const path = r.pick(PATHS)
  switch (r.int(14)) {
    case 11:
      return `https://${host}${decodeURI(path)}`
    case 12:
      return `${decodeURI(path)} ${r.pick(WORDS)}`
    case 0:
      return `https://${host}${path}`
    case 1:
      return `http://${host}${path}`
    case 2:
      return `${host}${path}`
    case 3:
      return `x${host}${path}`
    case 4:
      return `Ahora en: Título de ${r.pick(WORDS)} — https://${host}${path}`
    case 5:
      return `→ ${path || '/'} «${r.pick(WORDS)}»`
    case 6:
      return `${r.pick(WORDS)}${path}`
    case 7:
      return `${host}`
    case 8:
      return JSON.stringify({ url: `https://${host}${path}`, q: r.pick(WORDS) })
    default:
      return r.pick(WORDS)
  }
}

function text(r: ReturnType<typeof random>, atoms: number): string {
  let out = ''
  for (let i = 0; i < atoms; i++) out += atom(r) + r.pick(GAPS)
  return out
}

/** A random conversation's messages: what she said, what the agent wrote, what was read. */
function messages(r: ReturnType<typeof random>, n: number) {
  return Array.from({ length: n }, () => {
    const body = text(r, 1 + r.int(14))
    switch (r.int(7)) {
      case 0:
        return { role: 'user' as const, content: body, source: 'app' }
      case 1:
        return { role: 'assistant' as const, content: body, toolCalls: [{ id: `call_${r.int(1e9)}`, name: 'browser_open', arguments: JSON.stringify({ url: `https://${r.pick(HOSTS)}${r.pick(PATHS)}`, note: body.slice(0, 40) }) }], source: 'agent' }
      case 2:
        return { role: 'assistant' as const, content: body, source: 'agent' }
      case 3:
        return { role: 'user' as const, content: body, source: 'heartbeat', meta: { written: { agent: [text(r, 3)], outside: [text(r, 3)] } } }
      case 4:
        return { role: 'tool' as const, content: body, toolName: 'agent_collaborate', toolCallId: 'x', source: 'tool' }
      default:
        return { role: 'tool' as const, content: body, toolName: 'web_search', toolCallId: 'x', source: 'tool' }
    }
  })
}

/** An address as an agent might write it: one that came up in the conversation, a variation of one, or its own. */
function query(r: ReturnType<typeof random>): string {
  const host = r.pick(HOSTS)
  const path = r.pick(PATHS)
  const scheme = r.chance(0.85) ? 'https://' : 'http://'
  switch (r.int(10)) {
    case 0:
      return `${scheme}${host.toUpperCase()}${path}`
    case 1:
      return `  ${scheme}${host}${path}  `
    case 2:
      return `${scheme}${host}${path}${r.pick(['', '/', '?a=b', '#z', '/%41'])}`
    case 3:
      return `${scheme}user:pw@${host}${path}`
    default:
      return `${scheme}${host}${path}`
  }
}

type Mode = 'whole' | 'whole-kept' | 'compact' | 'too-long'

/** Every answer provenance gives about one address and one piece of her text, in one mode of keeping the conversation. */
async function answers(ctx: any, urls: string[], secrets: string[]): Promise<unknown[]> {
  const asked = (f: () => unknown) => {
    try {
      return String(f())
    } catch (e: any) {
      return `refused: ${e.message}`
    }
  }
  return Promise.all([
    ...urls.flatMap((u) => {
      let host = ''
      try {
        host = new URL(u.trim()).hostname
      } catch {}
      return [urlOrigin(ctx, u), asked(() => checkOutboundUrl(ctx, u, 'browser_open')), asked(() => hostFromOutside(ctx, u)), host ? knownSite(ctx, host) : null, host ? codeHost(ctx, host) : null, host ? codeHost(ctx, host, 'name') : null]
    }),
    ...secrets.map((s) => personGave(ctx, s)),
  ])
}

function open(seed: number, mode?: 'ask' | 'auto') {
  const dir = mkdtempSync(join(tmpdir(), 'faro-compacta-'))
  const db = new Db(dir)
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const conversations = new ConversationService(db, dir)
  const chat = conversations.create('agt_1')
  const base = { agent: { id: 'agt_1', name: 'Faro' }, conversationId: chat.id, tainted: true }
  const autonomy = mode ?? (random(seed).chance(0.5) ? 'ask' : 'auto')
  const appOf = (conversations: any) => ({ conversations, db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? autonomy : d), all: () => [], get: () => undefined, setSetting() {} }, activity: { add() {} }, vault: { list: () => [] } })
  // Each mode is its own object, so that what one keeps is not what another reads.
  const ctxs = {
    whole: { ...base, app: appOf({ messages: (id: string, o: any) => conversations.messages(id, o), filesContext: (m: any) => conversations.filesContext(m) }) },
    'whole-kept': { ...base, app: appOf(Object.create(conversations)) },
    compact: { ...base, app: appOf(Object.create(conversations)) },
    'too-long': { ...base, app: appOf(Object.create(conversations)) },
  } as Record<Mode, any>
  const limits = { ...keptLimits }
  const withMode = (mode: Mode, f: () => Promise<unknown[]>) => {
    Object.assign(keptLimits, limits, mode === 'compact' ? { chatText: 0 } : mode === 'too-long' ? { chatText: 0, compactText: 0 } : {})
    try {
      return f()
    } finally {
      Object.assign(keptLimits, limits)
    }
  }
  const compare = async (why: string, urls: string[], secrets: string[]) => {
    const expected = await withMode('whole', () => answers(ctxs.whole, urls, secrets))
    for (const mode of ['whole-kept', 'compact', 'too-long'] as Mode[]) {
      // Twice: the second one is answered from what the first one kept.
      for (let round = 0; round < 2; round++) assert.deepEqual(await withMode(mode, () => answers(ctxs[mode], urls, secrets)), expected, `seed ${seed}, ${why}, ${mode}, round ${round + 1}`)
    }
    return expected
  }
  return { db, conversations, chat, compare, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('compacting a text keeps every run a search can find something in, with the gaps and the lines that name a page', () => {
  assert.equal(compactText('Hola qué tal. Mira https://a.example/x?y=1, o (b.example/p) y nada más'), 'tal.\nhttps://a.example/x?y=1,\nb.example/p')
  // A gap is kept only between two runs that were next to each other: where something was cut, a line break stands.
  assert.equal(compactText('→ /k/ «x.y» uno dos a/b'), '→ /k/ «x.y\na/b')
  // The line that names the page is kept whole, whatever it says.
  assert.equal(compactText('antes sin nada\nAhora en: Una página sin más — https://a.example/\nel texto de después'), 'Ahora en: Una página sin más — https://a.example/')
  assert.equal(compactText('solo palabras sin señales'), '')
  // To its end: the quote after its address, and the space of a bare «Ahora en: », with the cut after them.
  assert.equal(compactText('Ahora en: Portada — https://a.example>\nhola mira /pedido/1 ya'), 'Ahora en: Portada — https://a.example>\n/pedido/1')
  assert.equal(compactText('a.b\nAhora en: \nhola /pedido/1'), 'a.b\nAhora en: \n/pedido/1')
  assert.equal(compactText('hola\nAhora en: '), 'Ahora en: ')
})

/** The chat holds only this: her words, then what a tool read. (Taking the old messages out moves the revision: nothing kept from them is used.) */
function reading(world: ReturnType<typeof open>, hers: string, content: string, toolName: string) {
  world.db.run('DELETE FROM messages WHERE conversation_id = ?', world.chat.id)
  world.conversations.add(world.chat.id, { role: 'user', content: hers, source: 'app' })
  world.conversations.add(world.chat.id, { role: 'tool', content, toolCallId: 'x', toolName, source: 'tool' })
}

test('a page line is read to its end in the compact form: the quote that closes its address and a bare «Ahora en: » say what they said', async () => {
  const read = [
    'Ahora en: Portada — https://a.example>\nhola mira /pedido/123456 ya',
    'Ahora en: Portada — https://b.example"\nhola mira /pedido/123456 ya',
    'Ahora en: Portada — https://a.example/\nlinea\nAhora en: \nhola mira /pedido/123456 ya',
  ]
  const urls = ['https://b.example/pedido/123456', 'https://a.example/pedido/123456']
  const answered: unknown[][] = []
  const worlds = { ask: open(1, 'ask'), auto: open(2, 'auto') }
  try {
    for (const content of read) {
      for (const [mode, world] of Object.entries(worlds)) {
        reading(world, 'Mira mi pedido en b.example', content, 'web_fetch')
        answered.push(await world.compare(`${JSON.stringify(content)}, ${mode}`, urls, []))
      }
    }
  } finally {
    for (const world of Object.values(worlds)) world.cleanup()
  }
  // They are not all the same answer: what the page line says decides it.
  assert.ok(new Set(answered.map((a) => JSON.stringify(a))).size > 1)
})

test('page lines whatever ends them, and what is cut after them, give the same answers compact and whole, over generated readings', async () => {
  const HERE = ['a.example', 'b.example', 'www.b.example', 'shop.b.example', 'c.example']
  const ENDS = ['', '/', '>', '"', '»', ')', "'", ']', '”', '’', ' ', '  ', '\t', '/x>', ' — ', '#top', '?q=1"']
  const CUT = ['hola', 'mira', 'ya', 'nada', 'Ahora', 'en:', '—', 'ver']
  const NEEDLES = ['/pedido/123456', '/reset/abc123def', '/a/b']
  const worlds = [open(1, 'ask'), open(2, 'auto')]
  try {
  for (let seed = 1; seed <= 150; seed++) {
    const r = random(seed * 7919)
    const lines: string[] = []
    for (let i = 0, count = 2 + r.int(8); i < count; i++) {
      switch (r.int(5)) {
        case 0:
          lines.push(`${r.chance(0.2) ? `${r.pick(CUT)} ` : ''}Ahora en: ${r.pick(['Portada', 'Mi pedido', 'T'])} — https://${r.pick(HERE)}${r.pick(['', '/', '/p'])}${r.pick(ENDS)}${r.chance(0.3) ? ` ${r.pick(CUT)}` : ''}`)
          break
        case 1:
          lines.push(r.pick(['Ahora en: ', 'Ahora en:', 'Ahora en: —', `${r.pick(CUT)} Ahora en: `]))
          break
        case 2:
          lines.push(`${r.pick(CUT)} ${r.pick(CUT)}`)
          break
        default:
          lines.push(`${r.pick(CUT)}${r.pick([' ', '', '"', '('])}${r.pick(NEEDLES)}${r.pick([' ', '', '"', ')'])}${r.pick(CUT)}`)
      }
    }
    const content = lines.join(r.pick(['\n', '\n', '\r\n'])) + r.pick(['', '\n', ' '])
    const world = r.pick(worlds)
    reading(world, `Mira mi pedido en ${r.pick(HERE)}`, content, r.pick(['web_fetch', 'browser_open', 'web_search']))
    await world.compare(`seed ${seed}: ${JSON.stringify(content)}`, HERE.flatMap((h) => NEEDLES.map((p) => `https://${h}${p}`)), [])
  }
  } finally {
    for (const world of worlds) world.cleanup()
  }
})

test('the compact form answers every address check as the whole conversation does, over generated conversations', async () => {
  const stats = { cases: 0, wholeReads: 0 }
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed)
    const world = open(seed)
    try {
      const secrets: string[] = []
      const rounds = 1 + r.int(3)
      for (let round = 0; round < rounds; round++) {
        for (const m of messages(r, 3 + r.int(25))) {
          world.conversations.add(world.chat.id, m as any)
          if (m.role === 'user' && m.source === 'app') {
            const words = m.content.split(/\s+/).filter((w) => w.length >= 4)
            if (words.length) secrets.push(r.pick(words))
          }
        }
        const urls = Array.from({ length: 14 }, () => query(r))
        // Also the addresses of the conversation itself, as they stand in it.
        const said = world.conversations.messages(world.chat.id, { includeHidden: true }).flatMap((m: any) => m.content.match(/https?:\/\/[^\s"'<>[\]{}`]+/g) ?? [])
        for (let i = 0; i < 6 && said.length; i++) urls.push(r.pick(said))
        await world.compare(`round ${round + 1}`, urls, [...secrets.slice(-4), 'Lun4-Azul-77', '10:30'])
        stats.cases += urls.length
      }
      // Changes to what was said: the compact form starts over with them.
      const rows = world.conversations.messages(world.chat.id, { includeHidden: true })
      world.db.run('UPDATE messages SET content = ? WHERE id = ?', text(r, 6), rows[r.int(rows.length)]!.id)
      world.db.run('DELETE FROM messages WHERE id = ?', rows[r.int(rows.length)]!.id)
      world.conversations.redact(world.chat.id, 'tienda.example', '[oculto]')
      await world.compare('after edits', Array.from({ length: 10 }, () => query(r)), secrets.slice(-3))
      for (const m of messages(r, 4)) world.conversations.add(world.chat.id, m as any)
      await world.compare('after edits and new messages', Array.from({ length: 10 }, () => query(r)), secrets.slice(-3))
    } finally {
      world.cleanup()
    }
  }
  stats.wholeReads = keptNow({}).wholeReads
  // The compact form really answered (a conversation read whole for every question would pass the comparison too):
  // most checks did not need a whole reading.
  assert.ok(stats.wholeReads < stats.cases * 6 * 0.5, JSON.stringify(stats))
})

test('a final sigma is lowercased by what follows it, also across what the compact form cut away', async () => {
  // «a.ΑΣ.'x» lowercases to «a.ασ.'x» (the sigma is followed by a letter), but its compact form, «a.ΑΣ.», to «a.ας.»:
  // the host «a.ας» is not in that text, and the compact form must not say it is (in «Pregúntame antes» that is what
  // lets its path open).
  const world = open(1, 'ask')
  try {
    world.conversations.add(world.chat.id, { role: 'user', content: 'Mira mis pedidos', source: 'app' })
    world.conversations.add(world.chat.id, { role: 'tool', content: "Ver a.ΑΣ.'x y más cosas, y el enlace /pedido/123456 de otro sitio", toolCallId: 'x', toolName: 'web_search', source: 'tool' })
    const answered = await world.compare('a sigma', ['https://a.ας/pedido/123456', 'https://a.ας/', 'https://a.ασ/pedido/123456'], [])
    assert.equal(answered[0], 'agent')
  } finally {
    world.cleanup()
  }
})

test('an address with a space or a bracket in it is searched for in the whole conversation, not in what the compact form kept', async () => {
  const world = open(2, 'ask')
  try {
    world.conversations.add(world.chat.id, { role: 'user', content: 'Mira mis pedidos', source: 'app' })
    world.conversations.add(world.chat.id, { role: 'tool', content: 'Ver https://tienda.example/a b y https://tienda.example/wiki/Faro_(Alejandría) o https://tienda.example/q?x=[1] ya', toolCallId: 'x', toolName: 'web_search', source: 'tool' })
    const answered = await world.compare('spaces and brackets', ['https://tienda.example/a%20b', 'https://tienda.example/wiki/Faro_(Alejandría)', 'https://tienda.example/q?x=[1]', 'https://tienda.example/a%20c'], [])
    assert.equal(answered[0], 'read')
    assert.equal(answered[6], 'read')
  } finally {
    world.cleanup()
  }
})

test('a huge conversation gives the same answers compact and whole, and a check on it reads far less', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-compacta-'))
  const db = new Db(dir)
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const conversations = new ConversationService(db, dir)
  const chat = conversations.create('agt_1', 'task', 'Vigilar correo')
  const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua '.repeat(60)
  db.run('BEGIN')
  conversations.add(chat.id, { role: 'user', content: 'Vigila mi pedido en tienda.example', source: 'app' })
  for (let i = 0; i < 1400; i++) {
    conversations.add(chat.id, { role: 'assistant', content: `Voy a mirar ${i}`, toolCalls: [{ id: `call_${i}`, name: 'browser_open', arguments: JSON.stringify({ url: `https://news${i % 50}.example.com/a/${i}` }) }], source: 'agent' })
    conversations.add(chat.id, { role: 'tool', content: `Ahora en: Noticia ${i} — https://news${i % 50}.example.com/a/${i}\n${filler}\n→ https://news${i % 50}.example.com/b/${i} «otra»`, toolCallId: `call_${i}`, toolName: 'browser_open', source: 'tool' })
  }
  db.run('COMMIT')
  const chars = db.get<{ s: number }>('SELECT SUM(length(content) + length(COALESCE(tool_calls, \'\'))) AS s FROM messages')!.s
  assert.ok(chars > 10_000_000, `${chars} characters`)
  const app = (c: object) => ({ conversations: c, db: { setting: (_k: string, d: unknown) => d, all: () => [], get: () => undefined, setSetting() {} }, activity: { add() {} }, vault: { list: () => [] } })
  const base = { agent: { id: 'agt_1', name: 'Faro' }, conversationId: chat.id, tainted: true }
  const whole: any = { ...base, app: app({ messages: (id: string, o: any) => conversations.messages(id, o), filesContext: (m: any) => conversations.filesContext(m) }) }
  const compact: any = { ...base, app: app(Object.create(conversations)) }
  const urls = ['https://news7.example.com/a/7', 'https://news7.example.com/b/1399', 'https://news7.example.com/story/new?d=1', 'https://news7.example.com/', 'https://tienda.example/', 'https://tienda.example/pedido?d=1', 'https://news8.example.com/a/7', 'https://evil.example/c?d=x']
  const ask = (ctx: any) => answers(ctx, urls, ['Vigila mi pedido', 'nada'])
  const expected = await ask(whole)
  assert.deepEqual(await ask(compact), expected, 'compact, first read')
  // Kept (compact: a chat this long is past what is kept whole), and answered again without reading it.
  assert.equal(keptNow(compact.app.conversations).compact, 1)
  assert.ok(keptNow(compact.app.conversations).size < 4_000_000, `${keptNow(compact.app.conversations).size} counted`)
  const rows = { n: 0 }
  const real = compact.app.conversations.messages
  compact.app.conversations.messages = (...a: any[]) => {
    const got = real.apply(compact.app.conversations, a)
    rows.n += got.length
    return got
  }
  assert.deepEqual(await ask(compact), expected, 'compact, kept')
  const origins = (ctx: any, list: string[]) => list.map((u) => urlOrigin(ctx, u))
  // A check reads nothing of what it already holds, and only the messages added since, however long the chat is.
  rows.n = 0
  assert.deepEqual(origins(compact, urls), origins(whole, urls))
  assert.equal(rows.n, 0)
  conversations.add(chat.id, { role: 'tool', content: 'Ahora en: Otra — https://news7.example.com/c/1\nuna página', toolCallId: 'x', toolName: 'web_search', source: 'tool' })
  const more = [...urls, 'https://news7.example.com/c/1']
  rows.n = 0
  const after = origins(whole, more)
  rows.n = 0
  assert.deepEqual(origins(compact, more), after, 'compact, after a message')
  assert.ok(rows.n <= more.length, `${rows.n} messages read`)
  assert.deepEqual(await answers(compact, more, []), await answers(whole, more, []))
  compact.app.conversations.messages = real
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('the existing provenance cases give the same results with every conversation compact', () => {
  const ran = spawnSync(process.execPath, ['--import', new URL('./compacta-precarga.mjs', import.meta.url).pathname, '--test', '--test-timeout=300000', '--test-force-exit', new URL('./procedencia.test.ts', import.meta.url).pathname, new URL('./navegador-fiabilidad.test.ts', import.meta.url).pathname, new URL('./uso-fallos-reales.test.ts', import.meta.url).pathname], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FARO|MACCTL|CUA|NODE_TEST)_/.test(k))), FARO_WORK_DIR: mkdtempSync(join(tmpdir(), 'faro-trabajo-')) },
    encoding: 'utf8',
  })
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`.slice(-3000))
})
