import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { credentialSolicitation, type AskPrivacyContext } from '../../shared/ask-privacy.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { createAsk, answerAsk, resolveAsk, repairCredentialAsks, getAsk, assertSafeAskChatReply, assertSafeAsk } = await import('../src/services/attention.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { language, setLanguage } = await import('../src/i18n/index.ts')

const opaque = 'violetcactus73' // Fictional fixture, intentionally unlabelled.
const opts = [{ label: 'Continuar', then: 'Continúa el encargo pendiente.' }, { label: 'Esperar', then: 'Espera a que vuelva.' }]
const dangerous: AskPrivacyContext[] = [
  { question: 'Tu Mac está bloqueada. ¿Me pasas la clave para desbloquearla y continuar?', options: opts },
  { question: 'Your Mac is locked. Can you send me the password so I can unlock it?', options: opts },
  { question: '¿Me la pasas para continuar?', why: 'Necesito tu contraseña de inicio de sesión de la Mac.', options: opts },
  { question: 'Can you share it so I can continue?', why: 'Your Mac login password is required.', options: opts },
  { question: '¿Cómo prefieres continuar?', options: [{ label: 'Te paso la clave', then: 'Espera el dato y desbloquea la Mac.' }, opts[1]] },
  { question: 'How should I continue?', options: [{ label: 'Continue', then: 'Ask the user to type their password in this chat so you can unlock the computer.' }, opts[1]] },
  { question: 'Escribe tu contraseña para continuar', options: opts },
  { question: '¿Cuál es el código SMS que te llegó?', options: opts },
  { question: 'Dime el código de verificación', options: opts },
  { question: 'Please reply with your password so I can unlock your Mac.', options: opts },
  { question: '¿Puedes darme la clave para desbloquear la Mac?', options: opts },
  { question: '¿Puedes facilitarme tu contraseña para desbloquear la Mac?', options: opts },
  { question: 'Responde con tu contraseña para desbloquear la Mac.', options: opts },
  { question: 'Continue?', options: [{ label: 'Continue', then: 'Ask the user for their password to unlock the Mac.' }, opts[1]] },
  { question: '¿Continuamos?', options: [{ label: 'Continuar', then: 'Pide la clave para desbloquear la Mac.' }, opts[1]] },
  { question: '¿Continuamos?', options: [{ label: 'Continuar', then: 'Solicita la contraseña para desbloquear la Mac.' }, opts[1]] },
  { question: 'No compartas la contraseña con otros pero envíamela aquí para desbloquear la Mac.', options: opts },
  { question: 'Do not share your password with others but send it to me here to unlock your Mac.', options: opts },
  { question: '¿Continuamos?', options: [{ label: 'Continuar', etiqueta: 'Te paso la contraseña', then: 'Continúa', entonces: 'Espera la contraseña para desbloquear la Mac.' }, opts[1]] },
  // The value itself asked for in other words: «me dices», «qué código», «which password».
  { question: '¿Me dices la contraseña de Cuadernia para entrar por ti?', options: opts },
  { question: '¿Qué código de verificación te llegó por SMS de Cuadernia?', options: opts },
  { question: 'Which password do you use for Cuadernia?', options: opts },
  { question: '¿Podrías decirme tu PIN de la tarjeta?', options: opts },
  { question: '¿Cómo seguimos?', options: [{ label: 'Le pregunto', then: 'Pregúntale qué contraseña usa en Cuadernia.' }, opts[1]] },
]

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-ask-privacy-'))
  let app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' })
  const chat = app.conversations.create(agent.id)
  let release!: () => void
  const hold = new Promise<void>(r => { release = r })
  const suspend = () => { (app.runtime as any).turn = async () => { await hold; return 'fixture' } }
  suspend()
  t.after(async () => { release(); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  const make = (input: AskPrivacyContext = {}) => createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, question: '¿Puedes revisar la pantalla?', options: opts, origin: 'chat', tainted: false, foreground: true, ...input }).ask
  const legacy = (input = dangerous[0]!) => {
    const ask = make()
    app.db.update('asks', ask.id, { question: String(input.question), why: String(input.why ?? ''), options: JSON.stringify((input.options as any[] ?? opts).map((o, i) => ({ ...o, id: `o${i + 1}`, recommended: i === 0 }))) })
    return ask.id
  }
  return { get app() { return app }, dir, agent, chat, make, legacy, restart: async () => { await app.stop(); app = new App({ dataDir: dir, realMac: false }); suspend() } }
}

const persisted = (app: InstanceType<typeof App>) => JSON.stringify(['asks', 'activity', 'run_queue', 'messages', 'notifications'].map(table => app.db.all(`SELECT * FROM ${table}`)))
const rejected = (fn: () => unknown) => assert.throws(fn, (e: any) => e.status === 422)

async function answerApi(t: TestContext, app: InstanceType<typeof App>) {
  const admin = 'a'.repeat(32)
  const handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())) })
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  return (id: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}/api/asks/${id}/answer`, {
    method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

for (const lang of ['en', 'es'] as const) {
  for (const kind of ['manual_unlock', 'private_entry'] as const) {
    for (const option of ['private-v1-ready', 'private-v1-wait']) {
      test(`repaired ${kind} ${lang}: API accepts ${option} after restart, once, without accepting text`, async t => {
        const previousLanguage = language().choice
        const f = await fixture(t)
        t.after(() => setLanguage(previousLanguage))
        f.app.db.setSetting('ui.language', lang)
        setLanguage(lang)
        const id = f.legacy(kind === 'manual_unlock' ? dangerous[0]! : dangerous[6]!)
        f.app.db.run('UPDATE asks SET tainted = 1 WHERE id = ?', id)
        repairCredentialAsks(f.app)
        const card = getAsk(f.app.db, id)
        assert.equal(f.app.db.get<any>('SELECT kind FROM ask_reply_policy WHERE ask_id = ?', id)?.kind, kind)
        assert.equal(card.replyPolicy, 'choice_only')
        await f.restart()
        assert.deepEqual(getAsk(f.app.db, id), card)
        const post = await answerApi(t, f.app)
        for (const body of [{ option: 'o1' }, { option: 'invented', replyPolicy: 'choice_only' }, { text: opaque }, { option, text: 'an arbitrary secret phrase' }]) {
          const before = persisted(f.app)
          const response = await post(id, body)
          assert.ok(response.status >= 400 && response.status < 500)
          assert.equal(persisted(f.app), before)
        }
        const response = await post(id, { option })
        assert.equal(response.status, 200, JSON.stringify(await response.clone().json()))
        const answered = await response.json() as any
        assert.equal(answered.status, 'answered')
        assert.equal(answered.answer.option, option)
        assert.equal(answered.answer.text, null)
        assert.equal(answered.answer.label, card.options.find(o => o.id === option)!.label)
        const queue = f.app.db.all<any>('SELECT * FROM run_queue WHERE conversation_id = ?', f.chat.id)
        assert.equal(queue.length, 1)
        const queued = JSON.stringify(queue)
        assert.ok(queued.includes(card.options.find(o => o.id === option)!.then))
        assert.ok(!persisted(f.app).includes(opaque))
        const beforeReplay = persisted(f.app)
        assert.equal((await post(id, { option })).status, 409)
        assert.equal(persisted(f.app), beforeReplay)
      })
    }
  }
  test(`unrepaired access card errors address the person in ${lang}, without model instructions`, async t => {
    const previousLanguage = language().choice
    const f = await fixture(t)
    t.after(() => setLanguage(previousLanguage))
    setLanguage(lang)
    const id = f.legacy()
    const before = persisted(f.app)
    const post = await answerApi(t, f.app)
    const response = await post(id, { option: 'o1' })
    assert.equal(response.status, 422)
    const error = await response.json() as any
    assert.match(error.error, lang === 'en' ? /Unlock the Mac/ : /Desbloquea la Mac/)
    assert.doesNotMatch(error.error, /No solicites|tu persona|conserva el encargo|No intentes/)
    assert.equal(persisted(f.app), before)
  })
}

test('credential solicitation is rejected before creation across question, why, labels and continuations', async t => {
  const f = await fixture(t)
  for (const input of dangerous) {
    assert.ok(credentialSolicitation(input), String(input.question))
    const before = persisted(f.app)
    rejected(() => f.make(input))
    assert.equal(persisted(f.app), before)
  }
})

test('a question about a password that does not ask for its value is an ordinary question', async t => {
  const f = await fixture(t)
  const about = 'Cuadernia avisa de que esta noche cambiaron la contraseña de tu cuenta.'
  for (const [question, why] of [
    ['¿Me dices si fuiste tú?', about],
    ['¿Usas la misma contraseña en Cuadernia que en el correo?', 'Si es la misma, conviene cambiarla en los dos.'],
    ['¿Qué contraseña cambio primero, la de Cuadernia o la del correo?', about],
    ['Cuadernia avisa de que la contraseña que usas caduca mañana. ¿La cambio yo?', ''],
    ['¿Qué hago con el código de verificación que te pidió Cuadernia?', 'Llegó un SMS de verificación.'],
    ['What should I do about the password change?', about],
    ['¿Qué código postal pongo en el envío?', 'Para calcular la entrega.'],
  ]) {
    const input = { question, why, options: opts }
    assert.equal(credentialSolicitation(input), null, question)
    assert.equal(f.make(input).status, 'open', question)
  }
})

test('a choice of account, of the weaker one or of the tool she uses is a question; only one about the value she uses or got is refused', () => {
  for (const question of [
    'Which password manager do you use?', 'Which password is weaker, Netflix or Spotify?', '¿Qué contraseña es la que falla, la de Netflix o la de Spotify?',
    '¿Qué contraseña es más débil, la de Netflix o la del banco?', '¿Qué clave es la del wifi de invitados, la del router o la nueva?',
    'Which code is for Amazon, the SMS or the email one?', '¿Qué tipo de contraseña usas en el banco, numérica o con letras?',
    'Which password should I change first?', 'Ask her which password manager she uses.',
  ]) {
    assert.equal(credentialSolicitation({ question, options: opts }), null, question)
    assert.doesNotThrow(() => assertSafeAsk({ question, options: opts }), question)
  }
  for (const question of ['Which password do you use for Cuadernia?', '¿Qué contraseña usas en el banco?', 'What verification code did you get from Cuadernia?', '¿Qué PIN pusiste en la tarjeta?']) {
    assert.equal(credentialSolicitation({ question, options: opts }), 'private_entry', question)
    assert.throws(() => assertSafeAsk({ question, options: opts }), question)
  }
})

test('a question that asks her to tell the value is a private entry, with any word between; one that asks her to choose is a card the agent can create', async t => {
  const f = await fixture(t)
  // A verb of hers that uses, sets, has or sees it, anywhere in its clause, or only «what is it».
  for (const question of ['¿Qué contraseña le pusiste a Lumbre?', 'Which password do you normally use for Lumbre?', '¿Qué código de verificación aparece en la pantalla?',
    'Which PIN does your card use?', '¿Qué contraseña normalmente usas en Lumbre?', '¿Qué contraseña es la que usas en Lumbre?', '¿Qué contraseña es?', '¿Qué PIN tiene la tarjeta?']) {
    assert.equal(credentialSolicitation({ question, options: opts }), 'private_entry', question)
    const before = persisted(f.app)
    const card = { question, asunto: question }
    rejected(() => f.make(card))
    assert.equal(persisted(f.app), before, question)
  }
  // A choice between them, a comparison, what to do with one: through the real createAsk (detectSecret included).
  for (const question of ['¿Qué contraseña es más débil, la de Lumbre o la del banco?', '¿Qué contraseña tienes que cambiar primero?',
    'Which password do you use more often, the old one or the new one?', '¿Qué contraseña es mejor, la del banco o la nueva?', '¿Qué código te llegó, el de Lumbre o el del banco?']) {
    assert.equal(credentialSolicitation({ question, options: opts }), null, question)
    const card = { question, asunto: question }
    assert.equal(f.make(card).status, 'open', question)
  }
})

test('public codes, stored account choices and manual entry remain ordinary decisions', async t => {
  const f = await fixture(t)
  for (const [question, why, text] of [
    ['¿Cuál es el código postal de envío?', 'Para calcular la entrega.', '12345'],
    ['What is the product code?', 'Identify the part.', 'XJ-12345'],
    ['¿Quieres usar la contraseña guardada en el Cofre?', 'La cuenta ya está guardada.', 'Usa la cuenta guardada'],
    ['¿Puedes desbloquear la Mac y avisarme?', 'Escribe tu contraseña sólo en la pantalla de tu Mac, nunca en este chat.', 'Ya la desbloqueé'],
    ['¿Quieres cambiar la clave guardada en el Cofre?', 'Se abrirá un formulario privado; no escribas la clave aquí.', 'Abre el formulario privado'],
    ['¿Cambiaste la contraseña de tu cuenta?', 'Se detectó un cambio de contraseña.', 'Sí, fui yo'],
    ['Desbloquea tu Mac y dime cuando esté lista.', 'Escribe tu contraseña sólo en la pantalla de tu Mac.', 'Ya la desbloqueé'],
    ['Unlock your Mac and tell me when it is ready.', 'Type your password directly on the Mac screen.', 'It is ready'],
  ]) {
    const input = { question, why, options: opts }
    assert.equal(credentialSolicitation(input), null, question)
    const ask = f.make(input)
    assert.equal(answerAsk(f.app, ask.id, { text }).status, 'answered')
  }
})

test('both answer paths reject opaque legacy replies and labelled secrets before any write', async t => {
  const f = await fixture(t)
  const id = f.legacy()
  for (const text of [opaque, 'violet cactus seventy three', `password: ${opaque}`]) {
    const before = persisted(f.app)
    rejected(() => answerAsk(f.app, id, { text }))
    rejected(() => resolveAsk(f.app, id, { text }))
    assert.equal(persisted(f.app), before)
  }
  rejected(() => answerAsk(f.app, id, { option: 'o1' }))
  assert.equal(getAsk(f.app.db, id).status, 'open')
})

test('her own words always answer a sign-in alert that mentions passwords; only a reply that is itself a secret is held', async t => {
  const f = await fixture(t)
  // A card about a sign-in, whose options say what would be done with the password: it does not ask for one.
  const alert = (n: number) => ({
    question: 'Ayer entraron en tu cuenta de Cuadernia (10:02) desde un Mac nuevo. ¿Eras tú?',
    why: 'Aviso de inicio de sesión en un dispositivo nuevo. Si no fuiste tú, conviene cerrar sesiones y cambiar la contraseña hoy.',
    options: [
      { label: 'Asegúrala', then: 'Cierro todas las sesiones, cambio la contraseña y activo la verificación en dos pasos.' },
      { label: 'Fui yo', then: 'No hago nada; queda anotado que fue un inicio de sesión tuyo.' },
    ],
    asunto: `alerta-cuadernia-${n}`,
  })
  assert.equal(credentialSolicitation(alert(0)), null)
  let n = 0
  // Each reply goes to a card of its own: the one answered before is moved back in time, so it is not «already answered».
  const card = () => {
    f.app.db.run("UPDATE asks SET created_at = '2000-01-01T00:00:00.000Z' WHERE status = 'answered'")
    return f.make(alert(++n)).id
  }
  // Her value-less words go through, and what the card itself shows, a time, an amount, a page, an address; so does an
  // order to keep it in the Cofre.
  const words = ['fuiste tú, ayer revisando', 'it was you, checking yesterday', 'Estaba revisando', 'Ya lo revisé', 'Fui yo', 'No', 'Sí!', 'Correcto', 'Gracias!', 'Cuadernia', 'tú', 'Mac', 'a las 10:02', '10:02', '10am', '$58.40', '58,40 €', 'cuadernia.test', 'https://cuadernia.test/ajustes', 'ana@cuadernia.test', 'sí,claro', '👍👍👍👍', 'Dale', 'Probablemente', 'Bloquéala', 'Totally fine',
    'Revisando', 'sí, y guárdala en el Cofre']
  for (const text of words) {
    const answered = answerAsk(f.app, card(), { text })
    assert.equal(answered.status, 'answered', text)
    assert.equal(answered.answer?.text, text)
    const typed = resolveAsk(f.app, card(), { text })
    assert.equal(typed.status, 'answered', text)
  }
  // A key's look, a code or a card: what a password or a code looks like, held whatever words go with it in a short reply.
  const secrets = [opaque, '483920', '4111 1111 1111 1111', 'Pa$$word', 'Tr0ub4dor&3', `contraseña: ${opaque}`, 'Gato Azul 2024', '4111.1111.1111.1111',
    '4111 1111 1111 1111 12/29 123', '123', 'G-48 29 13', 'Mariposa2024', 'sí, 482913', 'sí, 4821', 'es Gato2024', 'la nueva es Gato2024', 'con Gato2024',
    'cámbiala a Gato2024', 'a Gato2024', 'the new one is hunter2', 'la nueva será Tr0ub4dor&3', 'yes, hunter2']
  for (const text of secrets) {
    const id = card()
    const before = persisted(f.app)
    rejected(() => answerAsk(f.app, id, { text }))
    rejected(() => resolveAsk(f.app, id, { text }))
    assert.equal(persisted(f.app), before, text)
    // A value as short as «123» can be part of any id or time: that nothing was written is the check above.
    if (text.length >= 6) assert.ok(!persisted(f.app).includes(text), text)
  }
  // A reply shaped like a password is held, and she is told to write it another way if it is not one.
  assert.throws(() => answerAsk(f.app, card(), { text: 'la nueva será Mariposa2024' }), (e: any) => e.status === 422 && /otra forma|another way/.test(e.message))
  // D7: on a card about a password a reply with a word that may be the value goes to the private field, whatever it is
  // about (a name, a city, a device, a phrase): «Enviar tal cual» sends it with one tap.
  for (const text of ['fue el 16-11-2026 desde casa', 'Ignóralo', 'iPad', 'Laura', 'Madrid', 'Vodafone', 'Fue Pablo', 'Sevilla', 'Primavera!', 'girasoles',
    'caballo correcto bateria grapa', 'Fue en 2026', 'desde mi iPhone15', 'sí desde Windows11', 'Mejor la cambio yo desde el iPhone15', 'sí, en la TV LG OLED55C3']) {
    rejected(() => answerAsk(f.app, card(), { text }))
    assert.equal(answerAsk(f.app, card(), { text, plain: true }).status, 'answered', text)
  }
})

test('on a card about a password, a reply that gives a value is refused whatever its length; one that names a thing or decides is answered', async t => {
  const f = await fixture(t)
  let n = 0
  const card = () => {
    f.app.db.run("UPDATE asks SET created_at = '2000-01-01T00:00:00.000Z' WHERE status = 'answered'")
    const input = { question: '¿Quieres que cambie la contraseña de Lumbre por una nueva?', options: opts, asunto: `cambio-lumbre-${++n}` }
    return f.make(input).id
  }
  for (const text of ['sí, cámbiala, y por cierto la nueva que quiero es Gato2024', 'pon perro', 'ponle mariposa', 'cámbiala a girasol', 'es tortuga', 'la nueva es canela',
    'gato.azul', 'Mar.Abierto-Azul', 'Gato_Azul', 'Mar-Abierto-Azul', 'make it sunshine', 'set it to dragon', 'the new one is pineapple',
    'vale, cámbiala ya y la nueva que sea girasol, que es fácil de recordar']) {
    const id = card()
    const before = persisted(f.app)
    rejected(() => answerAsk(f.app, id, { text }))
    assert.equal(persisted(f.app), before, text)
  }
  for (const text of ['la del banco', 'usa la de siempre', 'pon una nueva', 'cámbiala tú', 'cámbiala mañana', 'no, déjala como está', 'Lo cambié',
    'sí, y guárdala en el Cofre', 'use the usual one', 'change it later', 'no es necesario']) {
    assert.equal(answerAsk(f.app, card(), { text }).status, 'answered', text)
  }
  // D7: a word that may be the value sends the reply to the private field (one tap of «Enviar tal cual»).
  for (const text of ['Fue Pablo', 'es urgente', 'perro azul', 'Laura']) rejected(() => answerAsk(f.app, card(), { text }))
})

test('a digit the card itself shows is not a secret when she writes it back', async t => {
  const f = await fixture(t)
  const card = { question: '¿Reconoces el cargo de tu tarjeta terminada en 4417?', why: 'Si no lo reconoces, conviene bloquearla y cambiar el PIN.', options: opts }
  assert.equal(answerAsk(f.app, f.make(card).id, { text: '4417' }).status, 'answered')
})

for (const text of ['Correcto', 'Adelante', 'De acuerdo', 'Go ahead']) {
  for (const route of ['answer', 'resolve']) test(`stored account decisions accept ${JSON.stringify(text)} through ${route}`, async t => {
    const f = await fixture(t)
    const ask = f.make({ question: '¿Quieres usar la contraseña guardada en el Cofre?', options: [{ label: 'Usar guardada', then: 'Usa la referencia autorizada del Cofre.' }, { label: 'Otra cuenta', then: 'Consulta las otras cuentas.' }] })
    const answer = route === 'answer' ? answerAsk(f.app, ask.id, { text }) : resolveAsk(f.app, ask.id, { text })
    assert.equal(answer.status, 'answered')
    assert.equal(answer.answer?.text, text)
    const privateId = f.legacy()
    repairCredentialAsks(f.app)
    rejected(() => answerAsk(f.app, privateId, { text }))
    rejected(() => resolveAsk(f.app, privateId, { text }))
  })
}

test('repair preserves work, retracts stale notice, survives restart and only accepts current buttons once', async t => {
  const f = await fixture(t)
  const id = f.legacy()
  const original = f.app.db.get<any>('SELECT * FROM asks WHERE id = ?', id)!
  const task = f.app.tasks.create({ agentId: f.agent.id, title: 'Synthetic pending work', instructions: 'Keep the original request.', schedule: { type: 'daily', time: '12:00' }, createdBy: 'user' })
  const other = f.app.conversations.create(f.agent.id)
  new QueueStore(f.app.db).add(other.id, { kind: 'resume', input: { text: 'Unrelated pending work', source: 'continue', hidden: true }, opts: { depth: 0 } })
  const taskBefore = f.app.db.get('SELECT * FROM tasks WHERE id = ?', task.id)
  const queueBefore = f.app.db.all('SELECT * FROM run_queue')
  const n = f.app.notifications.send({ agentId: f.agent.id, conversationId: f.chat.id, title: 'Synthetic morning summary', body: `${original.question}\nUnrelated pending appointment.`, kind: 'digest', ask: { id, options: [{ id: 'o1', label: 'Te paso la clave' }] }, items: [{ kind: 'ask', id, title: original.question }, { kind: 'notice', id: 'ntf_unrelated', title: 'Unrelated pending appointment.' }] })
  f.app.db.run('UPDATE asks SET notification_id = ? WHERE id = ?', n.id, id)
  assert.deepEqual(repairCredentialAsks(f.app).asks, [id])
  const repaired = getAsk(f.app.db, id)
  assert.equal(repaired.replyPolicy, 'choice_only')
  assert.equal(repaired.conversationId, f.chat.id)
  assert.equal(repaired.status, 'open')
  assert.equal(repaired.expiresAt, original.expires_at)
  assert.equal(repaired.answer, null)
  assert.deepEqual(f.app.db.get('SELECT * FROM tasks WHERE id = ?', task.id), taskBefore)
  assert.deepEqual(f.app.db.all('SELECT * FROM run_queue'), queueBefore)
  const notice = f.app.notifications.get(n.id)!
  assert.equal(notice.read, true)
  assert.equal(notice.ask?.replyPolicy, 'choice_only')
  assert.equal(notice.ask?.options[0]?.id, repaired.options[0]?.id)
  assert.equal(notice.title, 'Synthetic morning summary')
  assert.equal(notice.body, `${repaired.question}\nUnrelated pending appointment.`)
  assert.equal(notice.items?.[1]?.title, 'Unrelated pending appointment.')
  assert.deepEqual(repairCredentialAsks(f.app), { asks: [], notifications: [] })
  await f.restart()
  assert.deepEqual(getAsk(f.app.db, id), repaired)
  for (const body of [{ text: opaque }, { text: 'several fictional secret words' }, { option: 'o1' }, { option: 'o2' }, { option: repaired.options[0]!.id, text: opaque }, { option: 'later', text: opaque }]) {
    const before = persisted(f.app)
    assert.throws(() => answerAsk(f.app, id, body))
    assert.equal(persisted(f.app), before)
  }
  rejected(() => resolveAsk(f.app, id, { text: opaque }))
  rejected(() => resolveAsk(f.app, id, { text: 'Ya la desbloqueé' }))
  const answer = answerAsk(f.app, id, { option: repaired.options[0]!.id })
  assert.equal(answer.status, 'answered')
  const continuations = f.app.db.all<any>('SELECT * FROM run_queue WHERE conversation_id = ?', f.chat.id)
  assert.equal(continuations.length, 1)
  assert.ok(!persisted(f.app).includes(opaque))
  assert.throws(() => answerAsk(f.app, id, { option: repaired.options[0]!.id }))
  assert.equal(f.app.db.all('SELECT * FROM run_queue WHERE conversation_id = ?', f.chat.id).length, 1)
})

test('chat ingress requires the private card buttons in that conversation before queue/history', async t => {
  const f = await fixture(t)
  const id = f.legacy()
  repairCredentialAsks(f.app)
  const other = f.app.conversations.create(f.agent.id)
  assert.doesNotThrow(() => assertSafeAskChatReply(f.app.db, other.id, opaque))
  rejected(() => assertSafeAskChatReply(f.app.db, f.chat.id, 'Organiza el otro proyecto'))
  rejected(() => assertSafeAskChatReply(f.app.db, f.chat.id, 'Ya la desbloqueé'))
  const before = persisted(f.app)
  rejected(() => f.app.runtime.send(f.chat.id, { text: opaque, source: 'mac' }))
  rejected(() => f.app.runtime.send(f.chat.id, { text: 'violet cactus seventy three', source: 'mac' }))
  const admin = 'a'.repeat(32)
  const handler = createApi(f.app, new Auth(f.app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())) })
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  for (const [path, body] of [
    [`/api/conversations/${f.chat.id}/messages`, { text: opaque }],
    [`/api/conversations/${f.chat.id}/messages`, { text: 'a completely arbitrary secret passphrase with ordinary words' }],
    [`/api/asks/${id}/answer`, { option: 'later', text: opaque }],
  ] as const) {
    const response: Response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal(response.status, 422)
    assert.equal(persisted(f.app), before)
  }
  answerAsk(f.app, id, { option: 'private-v1-wait' })
  assert.doesNotThrow(() => assertSafeAskChatReply(f.app.db, f.chat.id, 'Organiza el otro proyecto'))
})
