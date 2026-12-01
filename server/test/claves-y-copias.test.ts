import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Audit 3 (cajas y secretos): what is kept in plain text never holds a key of a shape detectSecret did not know (B001),
 * and detectSecret does not freeze the server on one long word (B025).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { detectSecret, detectStoredSecret, MemoryService } = await import('../src/memory/memory.ts')
const { Db } = await import('../src/db.ts')
const { cleanEpisode, planReflection } = await import('../src/memory/reflect.ts')
const { providerKeyIn, maskProviderKeys, KEY_SHAPE, accessKeyShapeIn } = await import('../../shared/provider-key.ts')
const { isVaultSecretText } = await import('../../shared/vault-chat.ts')
const { credentialIn } = await import('../src/skills/guard.ts')
const { coreTools } = await import('../src/tools/core.ts')

// Fakes of the shapes (made up here, none is a real key), put together in pieces: no line of the source has the shape
// of a live key that a secret scanner would stop.
const GEMINI = 'AIza' + 'SyD-FAKEfakeFAKEfake0123456789abcde'
const FAKE_KEYS: Record<string, string> = {
  gemini: `mi key de gemini es ${GEMINI}`,
  stripe: `en Stripe usa ${'sk_live'}_51H${'x'.repeat(22)}`,
  stripeRestricted: 'rk_test' + '_4eC39HqLyjWDarjtT1zdp7dc',
  github: 'token github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz',
  gitlab: 'glpat' + '-abcdefghij0123456789',
  huggingface: 'hf_abcdefghijklmnopqrstuvwxyz0123',
  pem: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
}
const PLAIN = ['Usa Bearer authentication para la API', 'Le gusta el pan de masa madre', 'El token de acceso caduca cada hora', 'Prefiere los commits en español']

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-claves-'))
  const db = new Db(join(dir, 'faro.db'))
  return { dir, db, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('B001: what is kept never holds a key of a shape nobody listed (Gemini, Stripe, GitHub, GitLab, Hugging Face, JWT, PEM)', () => {
  const { db, cleanup } = fresh()
  const m = new MemoryService(db)
  for (const [name, text] of Object.entries(FAKE_KEYS)) {
    assert.equal(detectStoredSecret(text), 'una clave de acceso', name)
    assert.throws(() => m.remember({ content: text }), /secretos/, `${name}: memory_remember`)
    assert.equal(cleanEpisode({ title: 'Pagos', summary: ['Proyecto Faro', text], open_loops: [text, 'Revisar la interfaz'] })!.summary, 'Proyecto Faro', `${name}: an episode keeps none`)
    assert.equal(cleanEpisode({ title: text, summary: ['Proyecto Faro'], open_loops: [] })!.title, 'Conversación', name)
    const plan = planReflection({ facts: [{ op: 'add', content: `Usa ${text}`, evidence: text }], agent_notes: [text, 'Respuestas cortas'] }, { conversationId: 'cnv_x', kind: 'chat', tainted: false, personTexts: [text], existing: new Map(), taskTitles: [] })
    assert.deepEqual(plan.facts, [], `${name}: reflection does not keep it as a fact`)
    assert.deepEqual(plan.notes, ['Respuestas cortas'], `${name}: nor as a note`)
  }
  for (const ok of PLAIN) {
    assert.equal(detectStoredSecret(ok), undefined, ok)
    assert.ok(m.remember({ content: ok }).id, ok)
  }
  cleanup()
})

test('B001: agent_note refuses a key of those shapes and still keeps an ordinary lesson', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-claves-'))
  const app = new App({ dataDir: dir })
  try {
    const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' } as any)
    const c = app.conversations.create(agent.id)
    const ctx = { app, agent, conversationId: c.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: false } as any
    const note = coreTools.find((t) => t.name === 'agent_note')! as any
    for (const text of [FAKE_KEYS.stripe!, FAKE_KEYS.gemini!, FAKE_KEYS.pem!]) await assert.rejects(note.run({ note: text }, ctx), /no se anota/)
    assert.equal(app.agents.get(agent.id).notes, '')
    await note.run({ note: 'Respuestas cortas y sin adornos' }, ctx)
    assert.match(app.agents.get(agent.id).notes, /Respuestas cortas/)
  } finally {
    app.skills.stop()
    app.backups.stop()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B001: a Gemini key pasted into the chat is a provider key (the composer opens its private form); the other shapes still reach the conversation', () => {
  assert.deepEqual(providerKeyIn(FAKE_KEYS.gemini!), { provider: 'google', key: GEMINI })
  assert.equal(maskProviderKeys(`usa ${GEMINI} ya`, (k) => `<${k.slice(-4)}>`), 'usa <FMBWY> ya'.replace('FMBWY', GEMINI.slice(-4)))
  assert.equal(isVaultSecretText(FAKE_KEYS.gemini!), true)
  // A JWT she asks about, a test key she wants tried, a PEM header: the model gets her message as before (only what
  // Faro keeps leaves them out, above).
  for (const name of ['stripe', 'stripeRestricted', 'gitlab', 'huggingface', 'pem', 'jwt']) assert.equal(isVaultSecretText(FAKE_KEYS[name]!), false, `${name}: her message goes to the model`)
  assert.equal(isVaultSecretText(`¿Qué dice este JWT del log? ${FAKE_KEYS.jwt}`), false)
  assert.equal(isVaultSecretText(`Prueba la API con ${'sk_test'}_51H${'x'.repeat(22)}`), false)
  for (const ok of PLAIN) assert.equal(isVaultSecretText(ok), false, ok)
  // The skills' guard reads the same list (and its own bearer header).
  for (const text of Object.values(FAKE_KEYS)) assert.equal(credentialIn(text), 'una clave de acceso', text)
  assert.equal(credentialIn('Authorization: Bearer abcdefgh12345678'), 'una clave de acceso')
  assert.equal(accessKeyShapeIn('Authorization: Bearer abcdefgh12345678'), false)
})

test('B001 (owner\'s limit): the gates read her messages as her words the way they did: a Gemini key in one is no reason to stop counting it', () => {
  // ask-decisions, credential-sources, vault-import and a collaboration's relay pass KEY_SHAPE (no new shape).
  assert.equal(isVaultSecretText(FAKE_KEYS.gemini!, KEY_SHAPE), false)
  for (const name of ['stripe', 'stripeRestricted', 'gitlab', 'huggingface', 'pem', 'jwt']) assert.equal(isVaultSecretText(FAKE_KEYS[name]!, KEY_SHAPE), false, name)
  // What counted before still does: a key of a known prefix, or one named as a token.
  assert.equal(isVaultSecretText('la clave es sk-abcdEFGH12345678', KEY_SHAPE), true)
  assert.equal(isVaultSecretText(FAKE_KEYS.github!, KEY_SHAPE), true)
})

test('B001: what the agent brings to provider_connect is held to no new shape (a Gemini key of another look still goes through)', () => {
  assert.equal(KEY_SHAPE.google, undefined)
})

test('B001 (owner\'s limit): typing into an app or a page and passing to another agent keep detectSecret\'s own list, the wider one is only for what is kept', () => {
  for (const [name, text] of Object.entries(FAKE_KEYS)) assert.equal(detectSecret(text), undefined, `${name}: detectSecret is as it was`)
  assert.equal(detectSecret('la clave es sk-abcdEFGH12345678'), 'una clave de acceso', 'the shapes it knew are still caught')
})

test('B025: detectSecret answers at once on one long unbroken word after a trigger word, and still tells what it told', () => {
  // A short run first: without the bound it is seconds, and the test fails there instead of hanging for hours on 100 000.
  const t1 = performance.now()
  assert.equal(detectSecret('clave de ' + 'a'.repeat(1500)), undefined)
  assert.ok(performance.now() - t1 < 200, `1500 letters took ${Math.round(performance.now() - t1)} ms`)
  for (const unit of ['a', '字', '9']) {
    for (const lead of ['clave de ', 'el código de ', 'mi contraseña para ', 'pin del ']) {
      const text = lead + unit.repeat(100_000)
      const t0 = performance.now()
      assert.equal(detectSecret(text), undefined)
      assert.ok(performance.now() - t0 < 500, `${lead}${unit}… took ${Math.round(performance.now() - t0)} ms`)
    }
  }
  // Several trigger words in a long text, and long words between short ones.
  const t0 = performance.now()
  detectSecret(('clave de ' + 'x'.repeat(5000) + ' ').repeat(40))
  assert.ok(performance.now() - t0 < 500, 'many long runs')
  // The same answer as the pattern it replaces on short texts (words of up to three, as before).
  const OLD = /(?<![\p{L}\p{N}])(?:contrase[ñn]as?|password|clave|pin|c[oó]digo)\s+(?:de|del|para)\s+(?:[\p{L}\p{N}]+\s*){0,3}?(?:\bes\b\s*:?|:|=)\s*(?=\S*\d)\S{4,}/iu
  const bits = ['clave', 'pin', 'código', 'de', 'del', 'wifi', 'es', ':', '=', 'gato123', '4821', 'a', 'casa', 'la', 'oficina', 'x9', ' ']
  let seed = 7
  let same = 0
  const pick = () => bits[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % bits.length]!
  for (let i = 0; i < 4000; i++) {
    const text = Array.from({ length: 3 + (i % 9) }, pick).join(i % 3 ? ' ' : '')
    if (/(?:sk-|ghp_)/.test(text)) continue
    const old = OLD.test(text)
    // The earlier rules of detectSecret may also answer: compare the one this pattern is, through a text only it can match.
    const asked = detectSecret(text) === 'una contraseña o código'
    if (old) { assert.ok(asked, text); same++ }
  }
  assert.ok(same > 10, `only ${same} texts compared`)
  // What it caught before, it catches.
  for (const s of ['La clave del wifi es gato123', 'el pin de la tarjeta es 1234', 'clave de wifi: abc1', 'contraseña para el router de casa es Gato2024'.replace('el router de casa', 'el router'), 'password de la oficina = h4ck3r99', 'código del garaje es 4821#']) assert.ok(detectSecret(s), s)
  for (const s of ['La clave del éxito es la constancia', 'su código postal es 28001 en Madrid', 'clave de ' + 'a'.repeat(100) + ' es la constancia']) assert.equal(detectSecret(s), undefined, s)
})

test('B025: the other detectors of a message are linear on a long unbroken word too', () => {
  const words = ['a', '字', '1', 'a-', '9 '].map((u) => u.repeat(60_000))
  for (const w of words) {
    for (const text of [w, `contraseña: ${w}`, `usuario ${w}`, `mi clave de ${w}`, `${w}@`, `Authorization: Bearer ${w}`]) {
      const t0 = performance.now()
      detectStoredSecret(text)
      isVaultSecretText(text)
      credentialIn(text)
      providerKeyIn(text)
      assert.ok(performance.now() - t0 < 1500, `${text.slice(0, 24)}… took ${Math.round(performance.now() - t0)} ms`)
    }
  }
})
