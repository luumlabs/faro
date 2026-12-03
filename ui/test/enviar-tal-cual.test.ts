import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement, type Context, type ReactElement } from 'react'
import { t as text } from '../src/i18n/index.ts'
import { isVaultSecretText } from '../../shared/vault-chat.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { typeInto, valueOf, withFields } from './support/fields.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * «Enviar tal cual» in a page (views/Faro.tsx, chat/Thread.tsx, chat/Private.tsx, ui/AskCard.tsx), over the real store,
 * drafts and questions, with a Mac the test holds. Her words that read as a password open the private form in the
 * thread; only a form her own message opened offers to send them as she wrote them, once, as any message goes; nothing
 * of them reaches a draft or the page's storage, and they are gone with the form. The same on a question's card. A Mac
 * that still reads them as a password gets the form back, with them. Invented people, sites and keys only.
 */

const CNV = 'cnv_marta'
const AGENT = { id: 'agt_faro', name: 'Faro', role: 'main', glyph: 'faro', color: '', tagline: '', persona: '', provider: 'local', model: 'synthetic', reasoning: 'auto', tools: [], notes: '' }
const AT = '2026-11-23T09:00:00.000Z'
const CONVERSATION = { id: CNV, agentId: AGENT.id, title: 'Cuadernia', incognito: false, createdAt: AT, updatedAt: AT }
const TASK = { ...CONVERSATION, id: 'room_itinerary', kind: 'task', title: 'Itinerario' }
const said = (id: string, seq: number, role: 'user' | 'assistant', content: string) => ({ id, seq, conversationId: CNV, role, content, reasoning: '', source: role === 'user' ? 'mac' : 'agent', hidden: false, createdAt: AT })
const GITHUB = ['ghp', 'FakeToken0123456789abTalCual'].join('_')
/** Held by the reading in every version: a value beside its label, and no whole login. */
const HELD = 'mi contraseña de Cuadernia es Gato2024'
const WHOLE = 'sitio: cuadernia.example\nusuario: marta@correo.example\ncontraseña: Gato2024'

/** The Mac, as this page sees it: what it was asked, and how it answers. */
const mac = {
  calls: [] as { method: string; path: string; body: any; signed: boolean }[],
  messages: [said('msg_1', 1, 'user', 'Hola'), said('msg_2', 2, 'assistant', 'Hola, Marta.')] as unknown[],
  asks: new Map<string, any>(),
  /** The private forms Faro itself opened in this conversation (an account it prepared, a provider's key). */
  prepared: [] as unknown[],
  choiceError: 0,
  routeToTask: undefined as 'task-followup' | 'task-assignment' | 'choice' | undefined,
  providerKey: undefined as unknown,
  /** Her message: what the Mac answers (or throws). */
  message: (_body: any): unknown => ({ runId: 'run_1', queued: false }),
  /** Her answer to a question. */
  answer: (id: string, body: any): unknown => ({ ...mac.asks.get(id), status: 'answered', answer: { option: null, label: String(body.text).slice(0, 80), text: body.text, at: AT } }),
  route(method: string, path: string, body: any, signed = false) {
    mac.calls.push({ method, path, body, signed })
    if (method === 'GET' && path === `/api/agents/${AGENT.id}/current`) return CONVERSATION
    if (method === 'GET' && path === `/api/conversations/${CNV}`) return CONVERSATION
    if (mac.routeToTask && method === 'GET' && path === `/api/conversations/${TASK.id}`) return TASK
    if (mac.routeToTask && method === 'GET' && path.startsWith(`/api/conversations/${TASK.id}/messages`)) return []
    if (mac.routeToTask && method === 'POST' && ['/api/faro/messages', '/api/faro/task-choice'].includes(path)) {
      if (mac.routeToTask === 'choice') {
        if (mac.choiceError === -1) throw new view.ApiError('Hay demasiadas tareas.', 409, 'task_choice_ambiguous')
        if (!body.taskChoiceId) return { taskChoice: { requestId: body.requestId, options: ['tsk_one', 'tsk_two'].map(id => ({ id, title: 'Itinerario', createdAt: AT, nextRunAt: null })) }, conversationId: 'another-visible-branch', queued: false }
        if (mac.choiceError) throw new view.ApiError('Elección no disponible', mac.choiceError)
      }
      return { conversationId: TASK.id, messageId: 'msg_routed', task: { id: 'task_trip', conversationId: TASK.id, title: TASK.title },
        decision: { action: 'stay', branchId: TASK.id, reason: mac.routeToTask } }
    }
    if (method === 'GET' && path.startsWith(`/api/conversations/${CNV}/messages`)) return mac.messages
    if (method === 'GET' && path.startsWith('/api/vault/create-requests')) return mac.prepared
    if (method === 'GET' && path.startsWith('/api/provider-key')) return { request: mac.providerKey }
    if (method === 'GET' && path.startsWith('/api/asks/')) return mac.asks.get(decodeURIComponent(path.slice('/api/asks/'.length)))
    if (method === 'GET' && path.startsWith('/api/asks')) return [...mac.asks.values()]
    if (method === 'POST' && path === `/api/conversations/${CNV}/messages`) return mac.message(body)
    if (method === 'POST' && /^\/api\/asks\/[^/]+\/answer$/.test(path)) return mac.answer(decodeURIComponent(path.split('/')[3]!), body)
    return method === 'GET' ? null : {}
  },
  reset() {
    mac.calls.length = 0
    mac.asks.clear()
    mac.prepared = []
    mac.routeToTask = undefined
    mac.choiceError = 0
    mac.providerKey = undefined
    mac.message = () => ({ runId: 'run_1', queued: false })
    mac.answer = (id, body) => ({ ...mac.asks.get(id), status: 'answered', answer: { option: null, label: String(body.text).slice(0, 80), text: body.text, at: AT } })
  },
  /** Her messages that went to the conversation (not the Cofre's way, not a question's answer). */
  sent: () => mac.calls.filter((c) => c.method === 'POST' && c.path === `/api/conversations/${CNV}/messages`),
}

/** The page's own storage: whatever the interface writes there, a test can read. */
const stored = new Map<string, string>()
const storage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, String(v)),
  removeItem: (k: string) => void stored.delete(k),
  clear: () => stored.clear(),
  key: (i: number) => [...stored.keys()][i] ?? null,
  get length() {
    return stored.size
  },
}
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true, writable: true })

interface View {
  TopSlotsContext: Context<{ context: HTMLElement | null; tools: HTMLElement | null }>
  Faro: (p: { active?: boolean }) => ReactElement
  AskCard: (p: { ask: unknown }) => ReactElement
  ApiError: new (message: string, status: number, code?: string) => Error
  attachClient: (c: unknown) => void
  getState: () => { messages: Record<string, { id: string; content: string; failed?: boolean; pending?: boolean; plain?: boolean }[]> }
  useStore: <T>(pick: (s: { asks: { id: string }[] }) => T) => T
  setState: (p: object) => void
  upsertAsk: (a: unknown) => void
  readDraft: (id: string) => string
  flushDrafts: () => void
}

/** The view as the app runs it, bundled whole: no stand-ins for the store, the drafts or the questions. */
async function bundle(): Promise<View> {
  const out = await build({
    entryPoints: [fileURLToPath(new URL('./support/chat-view.ts', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    logLevel: 'silent',
    external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/server'],
    define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{"DEV":false,"PROD":true}' },
    plugins: [{ name: 'no-css', setup: (b) => void b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' })) }],
  })
  const module = { exports: {} as View }
  new Function('require', 'module', 'exports', out.outputFiles[0]!.text)(createRequire(new URL('../package.json', import.meta.url)), module, module.exports)
  return module.exports
}

// The view first, while node has no page (its language stays Spanish; the platform module only asks for a bare
// window), then the page, then react-dom.
Object.assign(globalThis, { window: { addEventListener() {}, removeEventListener() {} }, location: { search: '', hash: '', href: 'http://127.0.0.1/' } })
const view = await bundle()
const dom = installDom()
withFields(dom)
withWindowAsks(dom)
Object.assign(globalThis, { HTMLTextAreaElement: FakeElement, location: { search: '', hash: '', href: 'http://127.0.0.1/' } })
Object.assign(dom.window, { location: (globalThis as { location: unknown }).location, innerWidth: 1280, innerHeight: 800, localStorage: storage, open() {}, dispatchEvent: () => true })
;(FakeElement.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {}
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const client = {
  onUnauthorized: undefined as unknown,
  get: async (path: string) => mac.route('GET', path, undefined),
  post: async (path: string, body: unknown = {}) => mac.route('POST', path, body),
  put: async (path: string, body: unknown) => mac.route('PUT', path, body),
  patch: async (path: string, body: unknown) => mac.route('PATCH', path, body),
  del: async (path: string) => mac.route('DELETE', path, undefined),
  signed: async (method: string, path: string, body: unknown) => mac.route(method, path, body, true),
  on: () => () => {},
  onStatus: (listener: (s: string) => void) => {
    listener('online')
    return () => {}
  },
  connect() {},
  close() {},
  send() {},
  watch() {},
  watchComputer() {},
  wake() {},
  holdMedia: async () => '',
  releaseMedia() {},
  mediaBlob: () => undefined,
}
view.setState({ agents: [AGENT] })
view.attachClient(client)

const fire = (el: FakeElement, type: string) => el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true }))
const words = (el: FakeElement) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
const button = (where: FakeElement, label: string) => where.querySelectorAll('button').find((b) => words(b) === label)
const AS_WRITTEN = text('chat.enviarTalCual')
/** Everything the page keeps in its storage, as one string. */
const kept = () => JSON.stringify([...stored.entries()])

async function mount(t: TestContext, element: ReactElement) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(element))
  await settle(80)
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host
}

/** Her conversation on screen, and what she writes in its field and sends. `before`: what the Mac holds as it opens. */
async function chat(t: TestContext, before: () => void = () => {}) {
  mac.reset()
  before()
  view.setState({ messages: {} })
  const header = dom.document.body.appendChild(dom.document.createElement('header'))
  t.after(() => header.parentNode?.removeChild(header))
  const host = await mount(t, createElement(view.TopSlotsContext.Provider,
    { value: { context: header as unknown as HTMLElement, tools: null } }, createElement(view.Faro as never, { active: true })))
  const field = host.querySelector('textarea')
  assert.ok(field, 'the conversation opened, with its field')
  const write = async (words: string) => {
    typeInto(field, words)
    await settle()
    fire(host.querySelector('form.composer')!, 'submit')
    await settle(60)
  }
  const form = () => host.querySelector('.private-card')
  const hers = () => (view.getState().messages[CNV] ?? []).filter((m) => m.id.startsWith('local:'))
  return { host, header, field, write, form, hers }
}

test('typing keeps dictation available beside a separate submit button for VoiceOver', async t => {
  const { field, host } = await chat(t)
  const control = () => host.querySelector('.composer-go button')!
  const mic = control()
  assert.equal(mic.getAttribute('aria-pressed'), 'false')
  typeInto(field, 'Hola, Faro')
  await settle()
  const send = host.querySelector('.composer-go button[type="submit"]')!
  // WebKit can retain the old accessibility role when React reuses the same DOM button.
  assert.ok(send !== mic)
  assert.equal(control(), mic)
  assert.equal(send.getAttribute('type'), 'submit')
  assert.equal(send.getAttribute('aria-label'), 'Enviar')
  assert.equal(send.hasAttribute('aria-pressed'), false)
  typeInto(field, '')
  await settle()
  assert.equal(host.querySelector('.composer-go button[type="submit"]'), null)
  assert.equal(control(), mic)
  assert.equal(control().getAttribute('aria-pressed'), 'false')
})

test('a routed task leaves the trunk open and preserves its next draft across a visit to the task', async t => {
  const c = await chat(t, () => { mac.routeToTask = 'task-followup' })
  await c.write('Para la tarea del itinerario, incluye el museo.')
  const receipt = c.host.querySelector('.task-receipt button')
  assert.ok(receipt)
  assert.match(words(receipt), /Itinerario/)
  assert.match(words(receipt), /Enviado a la tarea/)
  assert.equal(c.header.querySelector('.trunk-return'), null)
  typeInto(c.field, 'Otro tema en el tronco')
  await settle()
  fire(receipt, 'click')
  await settle(60)
  assert.ok(mac.calls.some(r => r.method === 'GET' && r.path === `/api/conversations/${TASK.id}`))
  const back = c.header.querySelector('.trunk-return')
  assert.ok(back)
  assert.equal(valueOf(c.host.querySelector('textarea')!), '')
  fire(back, 'click')
  await settle(60)
  assert.equal(valueOf(c.host.querySelector('textarea')!), 'Otro tema en el tronco')
  assert.equal(mac.calls.filter(r => r.path === '/api/faro/messages' && r.method === 'POST').length, 1)
  typeInto(c.host.querySelector('textarea')!, '')
  await settle()
})

const correction = 'Para la tarea del itinerario, añade una visita al museo.'
const choicesSent = () => mac.calls.filter(r => ['/api/faro/messages', '/api/faro/task-choice'].includes(r.path) && r.method === 'POST')

test('homonymous tasks keep an editable draft and choosing sends once under its original request', async t => {
  const c = await chat(t, () => { mac.routeToTask = 'choice' })
  await c.write(correction)
  assert.equal(valueOf(c.field), correction)
  assert.equal(c.hers().length, 0)
  const options = c.host.querySelectorAll('.task-choice-options button')
  assert.equal(options.length, 2)
  assert.notEqual(words(options[0]!), words(options[1]!))
  fire(options[1]!, 'click')
  await settle(60)
  assert.deepEqual(choicesSent().map(r => r.body.taskChoiceId), [undefined, 'tsk_two'])
  assert.equal(choicesSent()[0]!.body.requestId, choicesSent()[1]!.body.requestId)
  assert.equal(choicesSent()[1]!.body.text, correction)
  assert.deepEqual(choicesSent().map(r => r.path), ['/api/faro/messages', '/api/faro/task-choice'])
  assert.equal(c.host.querySelector('.task-choice'), null)
  assert.ok(c.host.querySelector('.task-receipt button'))
  assert.equal(valueOf(c.field), '')
  assert.equal(c.header.querySelector('.trunk-return'), null)
})

test('editing or cancelling a task choice keeps the new draft and sends nothing else', async t => {
  const c = await chat(t, () => { mac.routeToTask = 'choice' })
  await c.write(correction)
  typeInto(c.field, 'Otro encargo sobre las luces')
  await settle()
  fire(c.host.querySelector('.task-choice-options button')!, 'click')
  await settle()
  assert.equal(valueOf(c.field), 'Otro encargo sobre las luces')
  assert.equal(choicesSent().length, 1)
  assert.equal(c.host.querySelector('.task-choice'), null)
  await c.write(correction)
  fire(button(c.host.querySelector('.task-choice')!, 'Cancelar')!, 'click')
  await settle()
  assert.equal(choicesSent().length, 2)
  assert.equal(valueOf(c.field), correction)
  typeInto(c.field, '')
  await settle()
})

test('too many homonymous tasks offer a way to narrow the request and keep the draft', async t => {
  const c = await chat(t, () => { mac.routeToTask = 'choice'; mac.choiceError = -1 })
  await c.write(correction)
  assert.equal(valueOf(c.field), correction)
  assert.equal(c.hers().length, 0)
  assert.equal(choicesSent().length, 1)
  assert.equal(c.host.querySelector('.task-choice'), null)
  assert.match(words(c.host), /precisa el nombre/)
  typeInto(c.field, '')
  await settle()
})

for (const status of [404, 409, 410]) test(`an unavailable choice (${status}) restores the draft without falling back to the trunk`, async t => {
  const c = await chat(t, () => { mac.routeToTask = 'choice'; mac.choiceError = status })
  await c.write(correction)
  fire(c.host.querySelector('.task-choice-options button')!, 'click')
  await settle(60)
  assert.equal(valueOf(c.field), correction)
  assert.equal(choicesSent().length, 2)
  assert.equal(mac.sent().length, 0)
  assert.equal(c.hers().length, 0)
  assert.match(words(c.host), /Revisa el borrador/)
  typeInto(c.field, '')
  await settle()
})

test('a newly assigned job offers its own room while the next message can start from the trunk', async t => {
  const c = await chat(t, () => { mac.routeToTask = 'task-assignment' })
  await c.write('Compara las dos rutas del museo y prepara un itinerario.')
  assert.equal(words(c.host.querySelector('.task-receipt button')!), 'Abrir tarea «Itinerario»')
  assert.equal(c.header.querySelector('.trunk-return'), null)
  mac.routeToTask = undefined
  await c.write('¿Qué hora es?')
  assert.equal(c.host.querySelector('.task-receipt'), null)
  const sent = mac.calls.filter(r => r.method === 'POST' && r.path === '/api/faro/messages')
  assert.deepEqual(sent.map(r => r.body.currentBranchId), [CNV, CNV])
})

test('the form her message opened offers «Enviar tal cual»: one tap sends her words once, as she wrote them, and the form goes', async (t) => {
  const c = await chat(t)
  assert.equal(isVaultSecretText(HELD), true)
  await c.write(HELD)
  const form = c.form()
  assert.ok(form, 'her words opened the private form')
  assert.equal(valueOf(c.field), '', 'and left the field')
  assert.equal(c.hers().length, 0, 'no bubble')
  assert.equal(mac.sent().length, 0, 'nothing went yet')
  const action = button(form!, AS_WRITTEN)
  assert.ok(action, 'the way out is there')
  // Pressed twice before the page is drawn again: one message.
  fire(action!, 'click')
  fire(action!, 'click')
  await settle(60)
  assert.equal(mac.sent().length, 1)
  const [sent] = mac.sent()
  assert.equal(sent!.signed, false, 'an ordinary message: no Face ID')
  assert.equal(sent!.body.text, HELD)
  assert.equal(sent!.body.plain, true)
  assert.equal(typeof sent!.body.requestId, 'string')
  assert.equal(c.form(), null, 'the form went')
  assert.deepEqual(c.hers().map((m) => m.content), [HELD], 'her bubble, as any message')
  view.flushDrafts()
  assert.equal(view.readDraft(CNV), '')
  assert.doesNotMatch(kept(), /Gato2024/, 'nothing of it in the page\'s storage')
})

test('the forms Faro opened itself (an account it prepared, a provider\'s key) never offer «Enviar tal cual»', async (t) => {
  const c = await chat(t, () => {
    mac.prepared = [{ id: 'vcr_1', conversationId: CNV, agentId: AGENT.id, agentName: 'Faro', status: 'pending', fields: { domain: 'cuadernia.example', username: 'marta@correo.example', authMethod: 'password' }, token: '00000000-0000-4000-8000-000000000001', itemId: null, createdAt: AT, updatedAt: AT, expiresAt: '2099-01-01T00:00:00.000Z' }]
    mac.providerKey = { id: 'pkr_1', conversationId: CNV, status: 'pending', provider: 'groq', label: 'Groq', token: '00000000-0000-4000-8000-000000000002', createdAt: AT, updatedAt: AT, expiresAt: '2099-01-01T00:00:00.000Z' }
  })
  const cards = c.host.querySelectorAll('.private-card')
  assert.equal(cards.length, 2, 'both forms are on screen')
  assert.ok(button(cards[0]!, text('chat.cuentaGuardar')), 'the prepared account, with its own buttons')
  const offers = () => c.host.querySelectorAll('button').filter((b) => words(b) === AS_WRITTEN)
  assert.equal(offers().length, 0)
  // Her own message opens a third: only that one offers it.
  await c.write(HELD)
  assert.equal(c.host.querySelectorAll('.private-card').length, 3)
  assert.equal(offers().length, 1)
  assert.equal(offers()[0]!.closest('.private-card')?.getAttribute('aria-label'), text('chat.cuentaParaTuCofre'))
})

test('closing the form drops her words: nothing is sent and nothing is kept', async (t) => {
  const c = await chat(t)
  await c.write(HELD)
  fire(button(c.form()!, text('chat.cuentaAhoraNo'))!, 'click')
  await settle(60)
  assert.equal(c.form(), null)
  assert.equal(mac.sent().length, 0)
  assert.equal(c.host.querySelectorAll('button').filter((b) => words(b) === AS_WRITTEN).length, 0)
  view.flushDrafts()
  assert.doesNotMatch(kept(), /Gato2024/)
})

test('a form for what is private by its shape has no «Enviar tal cual»; a one-time code opens no form at all', async (t) => {
  const c = await chat(t)
  await c.write(`mi token de GitHub es ${GITHUB}`)
  assert.ok(c.form(), 'the private form opened')
  assert.equal(button(c.form()!, AS_WRITTEN), undefined)
  fire(button(c.form()!, text('chat.cuentaAhoraNo'))!, 'click')
  await settle(60)
  await c.write('código de verificación: 482913')
  assert.equal(c.form(), null)
  assert.equal(mac.sent().length, 0)
})

test('a whole login goes to the Cofre at once; the line under its receipts sends it as written, under the same key', async (t) => {
  const c = await chat(t)
  mac.message = (body) => (body.plain ? { runId: 'run_1', queued: false } : { vaultSaved: true, itemId: 'itm_1' })
  await c.write(WHOLE)
  const saved = mac.calls.find((x) => x.method === 'POST' && x.path === `/api/conversations/${CNV}/messages` && x.signed)
  assert.ok(saved, 'the whole login went straight to the Cofre, with her proof')
  assert.equal(c.form(), null, 'no form, no confirmation')
  const line = c.host.querySelector('.private-line')
  assert.ok(line && words(line).includes(text('chat.talCualEraParaMi')))
  fire(button(line!, AS_WRITTEN)!, 'click')
  await settle(60)
  const plain = mac.sent().filter((x) => x.body.plain === true)
  assert.equal(plain.length, 1)
  assert.equal(plain[0]!.body.text, WHOLE)
  assert.equal(plain[0]!.body.requestId, saved!.body.requestId, 'a Mac that still reads it as a password keeps nothing twice')
  assert.equal(c.host.querySelector('.private-line'), null)
})

test('the line under a whole login leaves with her next message', async (t) => {
  const c = await chat(t)
  mac.message = (body) => (body.plain || !isVaultSecretText(body.text) ? { runId: 'run_1', queued: false } : { vaultSaved: true, itemId: 'itm_1' })
  await c.write(WHOLE)
  assert.ok(c.host.querySelector('.private-line'))
  await c.write('Gracias, ya está')
  assert.equal(c.host.querySelector('.private-line'), null)
  assert.equal(mac.sent().filter((x) => x.body.plain).length, 0)
})

test('a Mac that still reads them as a password gets the form back, with her words, and the field says they did not go', async (t) => {
  const c = await chat(t)
  mac.message = (body) => {
    if (body.plain) throw new view.ApiError('Completa el sitio, el usuario y la contraseña en el formulario del Cofre.', 422)
    return { runId: 'run_1', queued: false }
  }
  await c.write(HELD)
  fire(button(c.form()!, AS_WRITTEN)!, 'click')
  await settle(80)
  assert.equal(mac.sent().length, 1)
  assert.ok(c.form(), 'the form is back')
  assert.equal(button(c.form()!, AS_WRITTEN), undefined, 'without the way that Mac does not take')
  assert.equal(c.hers().length, 0, 'no bubble is left behind')
  assert.match(words(c.host), new RegExp(text('chat.talCualNoSalio')))
})

test('a message sent as written that did not reach the Mac says so, and «Reintentar» sends it again as written', async (t) => {
  const c = await chat(t)
  mac.message = (body) => {
    if (body.plain) throw new TypeError('Load failed')
    return { runId: 'run_1', queued: false }
  }
  await c.write(HELD)
  fire(button(c.form()!, AS_WRITTEN)!, 'click')
  await settle(80)
  assert.deepEqual(c.hers().map((m) => [m.content, !!m.failed, !!m.plain]), [[HELD, true, true]])
  mac.message = () => ({ runId: 'run_1', queued: false })
  fire(button(c.host, text('ui.reintentar'))!, 'click')
  await settle(60)
  const [first, second] = mac.sent()
  assert.equal(second?.body.plain, true, 'again as written')
  assert.equal(second?.body.requestId, first!.body.requestId, 'under the same key')
  view.flushDrafts()
  assert.equal(view.readDraft(CNV), '', 'never in the draft')
  assert.doesNotMatch(kept(), /Gato2024/)
})

// ── A question's card ────────────────────────────────────────────────────────────────────────────────────────

const ask = (id: string, question: string) => ({
  id,
  agentId: AGENT.id,
  conversationId: CNV,
  question,
  why: '',
  options: [
    { id: 'o1', label: 'Sí, cámbiala', then: 'Cambia la contraseña.', recommended: true },
    { id: 'o2', label: 'No, déjala', then: 'No hagas nada.', recommended: false },
  ],
  status: 'open',
  nivel: 'ahora',
  later: false,
  answer: null,
  routine: false,
  expiresAt: '2099-01-01T00:00:00.000Z',
  createdAt: AT,
  updatedAt: AT,
})

/** The card as the thread draws it: from the store's question, so it goes while an answer travels and comes back if refused. */
function StoredCard({ id }: { id: string }) {
  const a = view.useStore((s) => s.asks.find((x) => x.id === id))
  return a ? createElement(view.AskCard as never, { ask: a }) : null
}

/** A card on screen, its own words written in its field and sent. */
async function card(t: TestContext, id: string, question = '¿Quieres que cambie la contraseña de Netflix por una nueva?') {
  mac.reset()
  const a = ask(id, question)
  mac.asks.set(id, a)
  view.upsertAsk(a)
  const host = await mount(t, createElement(StoredCard, { id }))
  fire(button(host, text('ui.otraCosa'))!, 'click')
  await settle()
  const field = () => {
    const el = host.querySelector('form.ask-write input')!
    // A field with no `type` attribute is a text field in a browser (its `type` reads «text»); so it is here.
    Object.defineProperty(el, 'type', { configurable: true, get: () => el.getAttribute('type') || 'text', set: (v: string) => el.setAttribute('type', v) })
    return el
  }
  const reply = async (words: string) => {
    typeInto(field(), words)
    await settle()
    fire(host.querySelector('form.ask-write')!, 'submit')
    await settle(60)
  }
  const answers = () => mac.calls.filter((x) => x.method === 'POST' && x.path === `/api/asks/${id}/answer`)
  return { host, field, reply, answers }
}

test('her answer on a card that reads as a password stays in its field, and the sentence that says so sends it as written', async (t) => {
  const c = await card(t, 'ask_tal_cual_1')
  await c.reply('la nueva es Gato2024')
  assert.equal(c.answers().length, 0, 'it never left this screen')
  assert.equal(valueOf(c.field()), 'la nueva es Gato2024', 'her words stay in the field')
  const line = c.host.querySelector('.ask-error')!
  assert.match(words(line), new RegExp(text('choiceCard.pareceUnaClave')))
  fire(button(line, AS_WRITTEN)!, 'click')
  await settle(60)
  assert.deepEqual(c.answers().map((x) => x.body), [{ text: 'la nueva es Gato2024', plain: true }])
  assert.equal(c.host.querySelector('.ask'), null, 'answered: the card went')
  view.flushDrafts()
  assert.doesNotMatch(kept(), /Gato2024/)
})

test('on a card, what is private by its shape is not offered as written, and changed words lose the offer', async (t) => {
  const c = await card(t, 'ask_tal_cual_2')
  await c.reply(GITHUB)
  assert.match(words(c.host.querySelector('.ask-error')!), new RegExp(text('choiceCard.esPrivado')))
  assert.equal(button(c.host, AS_WRITTEN), undefined)
  await c.reply('la nueva es Gato2024')
  assert.ok(button(c.host, AS_WRITTEN))
  typeInto(c.field(), 'la nueva es Gato2025')
  await settle()
  assert.equal(button(c.host, AS_WRITTEN), undefined, 'the offer was for the words it held')
  assert.equal(c.answers().length, 0)
})

test('on a card, a Mac that refuses her words sent as written says why, and they are not offered again', async (t) => {
  const c = await card(t, 'ask_tal_cual_3')
  mac.answer = () => {
    throw new view.ApiError('Introduce contraseñas y códigos en el campo privado del Cofre.', 422)
  }
  await c.reply('la nueva es Gato2024')
  fire(button(c.host, AS_WRITTEN)!, 'click')
  await settle(80)
  assert.equal(c.answers().length, 1)
  // The card went while the answer travelled and is back, open; the Mac's sentence is said in a note.
  assert.ok(c.host.querySelector('.ask'), 'the question is still hers to answer')
  const field = c.host.querySelector('form.ask-write input')
  if (field) assert.equal(valueOf(field), 'la nueva es Gato2024', 'if its field is open, her words are in it')
  assert.match(JSON.stringify((view.getState() as unknown as { toasts: unknown[] }).toasts.at(-1)), /campo privado del Cofre/)
  assert.equal(button(c.host, AS_WRITTEN), undefined)
})
