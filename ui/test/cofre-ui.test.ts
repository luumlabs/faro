import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { t as text } from '../src/i18n/index.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { typeInto, valueOf, withFields } from './support/fields.ts'
import { load } from './support/render.ts'

/*
 * Ajustes › Cofre in a page (acts.ts, Cofre.tsx): the filter by kind, and the private forms. What the old test of
 * this screen could not see by reading its source: the filter she chose still shows what is left, and a secret she
 * typed is out of the page the moment the form is sent, cancelled or fails. Invented accounts and words only.
 */

interface Call {
  method: string
  path: string
  body: Record<string, unknown>
}
/** What the device and the server are, here: invented rows, and a way to say «the vault changed». */
const rig = {
  vault: [] as unknown[],
  agents: [] as { id: string; name: string }[],
  listeners: [] as ((e: { type: string }) => void)[],
  calls: [] as Call[],
  fail: false,
  emit: (type: string) => rig.listeners.forEach((l) => l({ type })),
}
;(globalThis as unknown as { __cofre: typeof rig }).__cofre = rig

/** The two stand-ins of the page; the device is a Mac window or an iPhone. */
const stands = (platform: 'web' | 'mobile') => ({
  'api/platform.ts': `
    export const platform = '${platform}'
    export const haptic = async () => {}
    export const openExternal = async () => {}
    export const copyText = async () => true
    export const FaroSecure = {}
    export const autonomySigningMessage = () => ''
    export const biometricError = (e) => e
    export const ruleDeleteSigningMessage = () => ''
  `,
  'api/store.ts': `
    const R = () => globalThis.__cofre
    const S = { connectionEpoch: 0, browser: { connected: false }, settings: {}, conn: 'online', versions: {}, get agents() { return R().agents } }
    export const useStore = (pick) => pick(S)
    export const getState = () => S
    export const setState = () => {}
    export const api = () => ({
      get: async (path) => (path === '/api/vault' ? R().vault : path.startsWith('/api/agents/') ? { connected: false, sites: [] } : []),
      on: (cb) => { R().listeners.push(cb); return () => { R().listeners = R().listeners.filter((l) => l !== cb) } },
      del: async () => ({}),
      post: async () => ({}),
      signed: async (method, path, body) => {
        R().calls.push({ method, path, body })
        if (R().fail) throw new Error('No se pudo guardar')
        return {}
      },
    })
  `,
})

// The screen first, while node has no page (its language stays Spanish); then the page, then react-dom.
const { Cofre: OnTheMac } = await load<{ Cofre: () => unknown }>('src/ajustes/Cofre.tsx', stands('web'))
const { Cofre: OnThePhone } = await load<{ Cofre: () => unknown }>('src/ajustes/Cofre.tsx', stands('mobile'))
const dom = installDom()
withFields(dom)
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const row = (id: string, kind: 'login' | 'card', label: string, extra: object = {}) => ({
  id,
  kind,
  label,
  domains: kind === 'login' ? [`${id}.example`] : [],
  username: kind === 'login' ? 'ana@mail.example' : null,
  authMethod: 'password',
  brand: kind === 'card' ? 'Visa' : null,
  last4: kind === 'card' ? '4242' : null,
  agents: [],
  expiresAt: null,
  ...extra,
})
const typed = ['clave', 'nueva', 'de', 'prueba'].join('-')

const fire = (el: FakeElement, type: string) => el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true }))
const words = (el: FakeElement) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
const buttons = (where: FakeElement) => where.querySelectorAll('button')
const button = (where: FakeElement, text: string) => buttons(where).find((b) => words(b) === text)

async function open(t: TestContext, screen: () => unknown, vault: unknown[], agents: { id: string; name: string }[] = []) {
  rig.vault = vault
  rig.agents = agents
  rig.calls.length = 0
  rig.fail = false
  rig.listeners = []
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(screen as never)))
  await settle(60)
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host
}
const change = async (list: unknown[]) => {
  rig.vault = list
  flushSync(() => rig.emit('vault.updated'))
  await settle(60)
}

// ── The filter by kind ────────────────────────────────────────────────────────────────────────────────────────────

test('the kind she chose is dropped when the last one of that kind goes: her other accounts are listed again', async (t) => {
  const host = await open(t, OnTheMac, [row('a', 'card', 'Visa de prueba'), row('b', 'login', 'Sitio uno'), row('c', 'login', 'Sitio dos')])
  fire(button(host, text('ajustes.etiquetaTarjeta'))!, 'click')
  await settle()
  assert.match(words(host), /Visa de prueba/, 'only the card is listed under the chosen kind')
  assert.doesNotMatch(words(host), /Sitio uno/)

  await change([row('b', 'login', 'Sitio uno'), row('c', 'login', 'Sitio dos')])
  assert.match(words(host), /Sitio uno/)
  assert.match(words(host), /Sitio dos/)
  assert.doesNotMatch(words(host), new RegExp(text('ajustes.cofreSinResultados')), 'no «nothing matches» with no way to let go of the filter')

  // It was let go of for good: a card that arrives later does not bring the filter back and hide her accounts.
  await change([row('b', 'login', 'Sitio uno'), row('c', 'login', 'Sitio dos'), row('d', 'card', 'Otra tarjeta')])
  assert.match(words(host), /Sitio uno/, 'her accounts stay listed')
  assert.match(words(host), /Otra tarjeta/)
  const pressed = buttons(host.querySelector('.aj-cofre-kinds')!).filter((b) => b.getAttribute('aria-pressed') === 'true').map(words)
  assert.deepEqual(pressed, [text('ajustes.filtroTodas')], 'and the chip that is on is «all»')
})

test('the kinds are a group of buttons that say which one is on, and choosing another one moves it', async (t) => {
  const host = await open(t, OnTheMac, [row('a', 'card', 'Visa de prueba'), row('b', 'login', 'Sitio uno'), row('c', 'login', 'Sitio dos', { authMethod: 'email_code' })])
  const group = host.querySelector('.aj-cofre-kinds')!
  assert.equal(group.getAttribute('role'), 'group', 'a row of buttons, not a radio group that would owe its arrow keys')
  assert.equal(group.querySelectorAll('[role="radio"]').length, 0)
  const pressed = () => buttons(group).filter((b) => b.getAttribute('aria-pressed') === 'true').map(words)
  assert.deepEqual(buttons(group).map(words), [text('ajustes.filtroTodas'), text('ajustes.etiquetaContrasena'), text('ajustes.etiquetaCodigo'), text('ajustes.etiquetaTarjeta')])
  assert.deepEqual(pressed(), [text('ajustes.filtroTodas')], 'at first, all of them')
  fire(button(group, text('ajustes.etiquetaCodigo'))!, 'click')
  await settle()
  assert.deepEqual(pressed(), [text('ajustes.etiquetaCodigo')])
  assert.match(words(host), /Sitio dos/)
  assert.doesNotMatch(words(host), /Sitio uno/)
  fire(button(group, text('ajustes.filtroTodas'))!, 'click')
  await settle()
  assert.match(words(host), /Sitio uno/, '«all» lets go of it')
})

// ── The private forms ─────────────────────────────────────────────────────────────────────────────────────────────

/** The edit form of the account `label`: its row opened, then «Editar». */
async function editing(host: FakeElement, label: string) {
  const line = buttons(host).find((b) => b.getAttribute('aria-expanded') !== null && words(b).startsWith(label))!
  if (line.getAttribute('aria-expanded') !== 'true') fire(line, 'click')
  await settle(60)
  fire(button(host, text('ajustes.editarCuenta'))!, 'click')
  await settle()
  return host.querySelector('form')!
}
const secretField = (form: FakeElement) => form.querySelector('[name="password"]')!

test('a password typed to change one leaves the page when the form is sent, before the answer, and goes only in the signed request', async (t) => {
  const host = await open(t, OnTheMac, [row('a', 'login', 'Sitio uno'), row('b', 'login', 'Sitio dos')])
  const form = await editing(host, 'Sitio uno')
  const field = secretField(form)
  assert.equal(field.getAttribute('type'), 'password')
  assert.notEqual(field.getAttribute('data-secret'), null, 'a field the page keeps no copy of')
  typeInto(field, typed)
  assert.equal(valueOf(field), typed)
  fire(form, 'submit')
  assert.equal(valueOf(field), '', 'gone at once, not when the answer comes')
  await settle()
  assert.equal(rig.calls.length, 1)
  assert.equal(rig.calls[0]!.method, 'PATCH', 'a change to an account is signed: Face ID on the iPhone')
  assert.equal(rig.calls[0]!.path, '/api/vault/a')
  assert.equal(rig.calls[0]!.body.password, typed, 'it travels once, straight to its route')
  assert.equal(host.querySelector('form'), null, 'the form closed')
  assert.doesNotMatch(host.textContent ?? '', new RegExp(typed), 'nowhere on the page')
})

test('cancelling the form, or a save that fails, leaves no secret in the page', async (t) => {
  const host = await open(t, OnTheMac, [row('a', 'login', 'Sitio uno'), row('b', 'login', 'Sitio dos')])
  let form = await editing(host, 'Sitio uno')
  let field = secretField(form)
  typeInto(field, typed)
  fire(button(form, text('ajustes.cancelar'))!, 'click')
  assert.equal(valueOf(field), '', 'cancelled: emptied before it goes')
  await settle()
  assert.equal(host.querySelector('form'), null)

  rig.fail = true
  form = await editing(host, 'Sitio uno')
  field = secretField(form)
  typeInto(field, typed)
  fire(form, 'submit')
  await settle()
  assert.equal(valueOf(field), '', 'a refused save keeps nothing she typed')
  assert.notEqual(host.querySelector('form'), null, 'the form stays, with her other words, to try again')
  assert.match(words(host), /No se pudo guardar/, 'and says why')
  assert.doesNotMatch(host.textContent ?? '', new RegExp(typed))
})

test('on the Mac she says who may use the account; the iPhone never widens it', async (t) => {
  const agents = [{ id: 'ag1', name: 'Marta' }, { id: 'ag2', name: 'Leo' }]
  const account = row('a', 'login', 'Sitio uno', { agents: ['ag1'] })
  const mac = await open(t, OnTheMac, [account, row('b', 'login', 'Sitio dos')], agents)
  let form = await editing(mac, 'Sitio uno')
  const chips = form.querySelectorAll('.aj-agent-chip')
  assert.deepEqual(chips.map(words), ['Marta', 'Leo'])
  assert.deepEqual(chips.map((c) => c.getAttribute('aria-pressed')), ['true', 'false'])
  fire(chips[1]!, 'click')
  await settle()
  fire(form, 'submit')
  await settle()
  assert.deepEqual(rig.calls[0]!.body.agents, ['ag1', 'ag2'])

  const phone = await open(t, OnThePhone, [account, row('b', 'login', 'Sitio dos')], agents)
  form = await editing(phone, 'Sitio uno')
  assert.equal(form.querySelectorAll('.aj-agent-chip').length, 0, 'no way to give it to more agents from the phone')
  fire(form, 'submit')
  await settle()
  assert.equal(rig.calls[0]!.body.agents, undefined, 'and nothing about who is sent')
})
