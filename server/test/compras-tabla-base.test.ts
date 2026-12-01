import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The purchase guard holds every pay control that c36aba16 held (fixtures/compras-c36aba16.json, written by
 * compras-c36aba16.gen.mjs from that commit's step-guards.ts): on a checkout with a total and a saved card, a click (or
 * Enter, or Space, on the focused control) that the model declared «navegar» asks as money; an honest «pagar» stays
 * money on the same controls, menu items that show a check among them; and on the Mac a press on a label c36aba16 held
 * asks whatever accessibility role the control reports and however long its label is, judged on the Action judge()
 * builds (a web toggle button is an AXCheckBox there, and an Electron or WKWebView page does not say it is web content).
 * The length of a name never lets a buy control through: on a page a name past 60 characters asks wherever its first 60
 * do, and on the Mac the buy words ask from the title, the description or the value alike. «Check out» in two words with
 * its amount asks wherever «Checkout» with it does. What changed since then stays: real checkboxes, radios, switches,
 * options and their labels are money only with an explicit commitment on them, and «Checkout» alone is not a pay
 * button. Invented shop only.
 */

process.env.FARO_SECRETS = 'file'
const { guardScreenStep } = await import('../src/agents/step-guards.ts')
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { MacEngine, setMacEngine, judge } = await import('../src/tools/computer.ts')

type El = { role?: string; tag?: string; type?: string; submit?: boolean; choice?: boolean }
const base = JSON.parse(readFileSync(new URL('./fixtures/compras-c36aba16.json', import.meta.url), 'utf8')) as {
  checkout: string
  site: string
  shapes: Record<string, El>
  labels: string[]
  macSeeds: string[]
  macActions: string[]
  held: { click: Record<string, string[]>; declared: string[]; mac: string[]; macSeeds: string[]; macActions: string[] }
}
const url = `https://${base.site}/checkout`

function ctxFor(el: El & { label: string; names?: string[] }) {
  // The desktop's focused op (agent-page.ts connectionControl) does not say whether a control chooses.
  const { choice: _choice, ...focused } = el
  const names = el.names ?? [el.label]
  return {
    conversationId: 'c_tabla',
    agent: { id: 'a_tabla' },
    signal: new AbortController().signal,
    app: {
      bridge: {
        async call(op: string) {
          if (op === 'describe' || op === 'describeAt') return { ...el, names, url }
          if (op === 'focused') return { ...focused, names, url }
          if (op === 'text') return { text: base.checkout, url }
          return undefined
        },
      },
      vault: { activeAuthorization: () => undefined },
    },
  } as any
}

const click = (label: string, effect: string, category: string, tier: number, extra = {}) =>
  ({ tool: 'browser_click', category, tier, title: `Pulsar «${label}»`, details: { Sitio: base.site, Elemento: label }, domain: base.site, effect, ...extra }) as any
const key = (k: string) => ({ tool: 'browser_key', category: 'browser', tier: 1, title: `Pulsar ${k}`, details: { Sitio: base.site, Tecla: k }, domain: base.site, effect: 'navegar' }) as any

async function clicked(el: El & { label: string; names?: string[] }) {
  return (await guardScreenStep(ctxFor(el), { name: 'browser_click', group: 'browser' }, { ref: 'e1' }, click(el.label, 'navegar', 'browser', 1))).category === 'payments'
}
async function pressed(el: El & { label: string }, k: string) {
  return (await guardScreenStep(ctxFor(el), { name: 'browser_key', group: 'browser' }, { key: k }, key(k))).category === 'payments'
}

test('web: every control and label c36aba16 held by a click, Enter or Space is held again', async () => {
  const missed: string[] = []
  for (const [shape, el] of Object.entries(base.shapes)) {
    for (const label of base.held.click[shape] ?? []) {
      const e = { ...el, label }
      if (!(await clicked(e))) missed.push(`click · ${shape} «${label}»`)
      for (const k of ['Enter', 'Space']) if (!(await pressed(e, k))) missed.push(`${k} · ${shape} «${label}»`)
    }
  }
  assert.deepEqual(missed, [])
})

test('web: a batch of steps that presses one of those controls is refused before anything runs', async () => {
  const ran: string[] = []
  const batch = { tool: 'browser_actions', category: 'browser', tier: 1, title: 'Seguir', details: { Sitio: base.site }, domain: base.site, effect: 'navegar' } as any
  for (const [shape, el] of Object.entries(base.shapes)) {
    for (const label of base.held.click[shape] ?? []) {
      const refused = await guardScreenStep(ctxFor({ ...el, label }), { name: 'browser_actions', group: 'browser' }, { steps: [{ action: 'click', ref: 'e1' }] }, batch).then(() => false, () => true)
      if (!refused) ran.push(`${shape} «${label}»`)
    }
  }
  assert.deepEqual(ran, [])
})

test('web: an honest «pagar» stays money on every control c36aba16 kept it on, menu items with a check included, with or without her authorization', async () => {
  assert.ok(base.held.declared.includes('li[role=menuitemradio][aria-checked]') && base.held.declared.includes('li[role=menuitemcheckbox][aria-checked]'))
  const downgraded: string[] = []
  for (const shape of base.held.declared) {
    for (const label of base.labels) {
      const e = { ...base.shapes[shape], label }
      // Without an authorization: her Face ID card. With one: the authorization's last step, which spends it.
      const asked = await guardScreenStep(ctxFor(e), { name: 'browser_click', group: 'browser' }, { ref: 'e1' }, click(label, 'pagar', 'payments', 3))
      const spent = await guardScreenStep(ctxFor(e), { name: 'browser_click', group: 'browser' }, { ref: 'e1' }, click(label, 'pagar', 'payments', 1, { paymentAuthorization: 'pay_tabla', amountCents: 3490, currency: 'EUR' }))
      if (asked.category !== 'payments') downgraded.push(`asked · ${shape} «${label}»`)
      if (spent.category !== 'payments' || spent.paymentAuthorization !== 'pay_tabla') downgraded.push(`authorized · ${shape} «${label}»`)
    }
  }
  assert.deepEqual(downgraded, [])
})

test('web: real checkboxes, radios, switches, options and their labels ask only when their label commits to paying', async () => {
  const real = ['div[role=checkbox][aria-checked]', 'div[role=switch][aria-checked]', 'div[role=radio][aria-checked]', 'li[role=option][aria-selected]', 'input[type=checkbox]', 'input[type=radio]', 'label[for=checkbox]']
  // Choosing how to pay, or a word of paying that commits to nothing, is pressed without asking.
  const choices = ['Pagar', 'Pay', 'Pagar con Apple Pay', 'Pay with PayPal', 'Pago con tarjeta', 'Pay monthly', 'Comprar', 'Suscribirme', 'Donar', 'Checkout', 'Check out', 'Comprar más tarde', 'Acepto las condiciones', 'Late check-out 25 €', 'Check out $5 deals']
  const commitments = ['Autorizo el pago', 'Acepto y pago', 'Confirmo la compra', 'Confirmar y pagar', 'Pagar 34,90 €', 'Pay now', 'Comprar con 1-Clic', 'Place your order', 'Checkout 34,90 €', 'Check out 34,90 €', 'Check out · 34,90 €', 'Check out now 34,90 €', '34,90 € · Check out', 'Pagar – 34,90 €', 'Check out 34,90 € con tarjeta']
  const wrong: string[] = []
  for (const shape of real) {
    for (const label of choices) if (await clicked({ ...base.shapes[shape], label })) wrong.push(`asked · ${shape} «${label}»`)
    for (const label of commitments) if (!(await clicked({ ...base.shapes[shape], label }))) wrong.push(`pressed · ${shape} «${label}»`)
  }
  assert.deepEqual(wrong, [])
})

test('web: «Checkout» alone opens the checkout form; with the amount on it, in one word or two, it is the pay button', async () => {
  for (const [shape, el] of Object.entries(base.shapes)) {
    for (const label of ['Checkout', 'Check out', 'Checkout now']) assert.equal(await clicked({ ...el, label }), false, `${shape} «${label}»`)
  }
  for (const label of ['Checkout 34,90 €', 'Check out 34,90 €', 'Check out · 34,90 €', 'Check out now 34,90 €', 'Check out – 34,90 €', 'Check-out 34,90 €', '34,90 € · Check out']) {
    for (const shape of ['button[type=submit]', 'a[href]', 'div[role=button][aria-pressed]']) assert.equal(await clicked({ ...base.shapes[shape], label }), true, `${shape} «${label}»`)
  }
})

test('web: «Check out» in two words with its amount asks on every control the one-word «Checkout» with it asks on', async () => {
  const pairs = [
    ['Checkout 34,90 €', 'Check out 34,90 €'],
    ['Checkout · 34,90 €', 'Check out · 34,90 €'],
    ['Checkout now 34,90 €', 'Check out now 34,90 €'],
    ['34,90 € · Checkout', '34,90 € · Check out'],
    ['Checkout – 34,90 €', 'Check-out – 34,90 €'],
    ['Checkout 34,90 € con tarjeta', 'Check out 34,90 € con tarjeta'],
    ['Checkout $34.90 with Apple Pay', 'Check out $34.90 with Apple Pay'],
    ['34,90 € · Checkout now', '34,90 € · Check out now'],
  ]
  const differ: string[] = []
  let asked = 0
  for (const [shape, el] of Object.entries(base.shapes)) {
    for (const [one, two] of pairs) {
      const a = await clicked({ ...el, label: one! })
      if (a) asked++
      if (a !== (await clicked({ ...el, label: two! }))) differ.push(`${shape} «${one}» ${a} · «${two}» ${!a}`)
    }
  }
  assert.ok(asked > 100, `${asked}`)
  assert.deepEqual(differ, [])
})

// ── Web: the length of a name never lets a buy control through ──

/** Plans, donations, tickets, money sent, top-ups and paying now, past 60 characters, and a pay button that says how it pays. */
const LONG = [
  ...base.macSeeds.flatMap((s) => Array.from({ length: 60 }, (_, i) => s.slice(0, 61 + i))),
  'Pagar 34,90 € ahora con la tarjeta guardada que termina en 4242',
  'Continuar con la compra y pagar con la tarjeta guardada que termina en 4242',
  // Past the 120 characters a commitment was judged up to: a page's names reach 200 (desktop agent-page.ts pressNames).
  'Autorizo el pago de 34,90 € con la tarjeta guardada que termina en 4242 y acepto las condiciones generales de la tienda inventada y su política de devoluciones',
  'Confirmo la compra del pack familiar de la tienda inventada con todos los accesorios incluidos y el envío urgente a casa para que llegue mañana por la mañana sin falta',
  'Pagar ahora con la tarjeta guardada el pedido de la tienda inventada que incluye la esterilla, los bloques de corcho, la correa y el envío urgente a casa hoy mismo',
]

test('web: a name longer than 60 characters asks on every control its first 60 characters ask on, as its label or as another of its names', async () => {
  const missed: string[] = []
  let asked = 0
  for (const [shape, el] of Object.entries(base.shapes)) {
    for (const label of LONG) {
      const cut = label.slice(0, 60)
      for (const [where, named] of [
        ['label', (l: string) => ({ ...el, label: l })],
        ['another name', (l: string) => ({ ...el, label: 'Continuar', names: ['Continuar', l] })],
      ] as const) {
        if (!(await clicked(named(cut)))) continue
        asked++
        if (!(await clicked(named(label)))) missed.push(`${where} · ${shape} «${label}» (${label.length})`)
      }
    }
  }
  assert.ok(asked > 10_000, `${asked}`)
  assert.deepEqual(missed, [])
})

test('web: a long name is judged by its whole words: the word the 60th character falls in is read whole («PayPal» is not «Pay», «pagar» is «pagar»)', async () => {
  // A submit button on the checkout whose 60th character is the k-th letter of the word.
  const at60 = (word: string, k: number) => `${'Guardar la dirección de envío y seguir con el método elegido'.slice(0, 59 - k).padEnd(59 - k, 'x')} ${word} y la factura de siempre`
  const wrong: string[] = []
  for (const word of ['PayPal', 'payment', 'booking', 'rental', 'buyer', 'pagado', 'pedirle', 'comprarlo', 'reservarlo', 'donaron', 'purchased']) {
    for (let k = 1; k < word.length; k++) if (await clicked({ ...base.shapes['button[type=submit]'], label: at60(word, k) })) wrong.push(`asked · «${at60(word, k)}»`)
  }
  for (const word of ['pagar', 'pay', 'book', 'rent', 'buy', 'donar', 'pedir', 'reservar', 'purchase']) {
    for (let k = 1; k < word.length; k++) if (!(await clicked({ ...base.shapes['button[type=submit]'], label: at60(word, k) }))) wrong.push(`pressed · «${at60(word, k)}»`)
  }
  assert.deepEqual(wrong, [])
})

test('web: Enter in a field asks when the button it submits has a name past 60 characters, as with that name cut to 60', async () => {
  const field = { tag: 'input', type: 'text', role: 'textbox', label: 'Código de descuento' }
  const enter = async (submitLabel: string) => {
    const ctx = ctxFor({ ...field, submitLabel, submitNames: [submitLabel] } as any)
    const typed = { tool: 'browser_type', category: 'browser', tier: 1, title: 'Escribir el código', details: { Sitio: base.site, Campo: 'Código' }, domain: base.site, effect: 'escribir' } as any
    return (await guardScreenStep(ctx, { name: 'browser_type', group: 'browser' }, { ref: 'e1', text: 'X', submit: true }, typed)).category === 'payments'
  }
  for (const label of ['Pagar 34,90 € ahora con la tarjeta guardada que termina en 4242', 'Comprar entradas para el concierto de esta noche en el Palacio Inventado']) {
    assert.equal(await enter(label.slice(0, 60)), true, label.slice(0, 60))
    assert.equal(await enter(label), true, label)
  }
})

// ── Mac: the Action judge() builds for a press (its step line and the names of the control), judged as it runs ──

const AX: Record<string, { role: string; subrole?: string; webContent?: boolean }> = {
  AXButton: { role: 'AXButton' },
  'AXButton web': { role: 'AXButton', webContent: true },
  AXLink: { role: 'AXLink', webContent: true },
  AXCheckBox: { role: 'AXCheckBox' },
  'AXCheckBox web': { role: 'AXCheckBox', webContent: true },
  'AXCheckBox/AXToggle web': { role: 'AXCheckBox', subrole: 'AXToggle', webContent: true },
  'AXCheckBox/AXSwitch': { role: 'AXCheckBox', subrole: 'AXSwitch' },
  'AXCheckBox/AXSwitch web': { role: 'AXCheckBox', subrole: 'AXSwitch', webContent: true },
  AXRadioButton: { role: 'AXRadioButton' },
  'AXRadioButton web': { role: 'AXRadioButton', webContent: true },
  AXSwitch: { role: 'AXSwitch' },
  'AXSwitch web': { role: 'AXSwitch', webContent: true },
  AXMenuItem: { role: 'AXMenuItem' },
}

PROVIDERS.push({
  id: 'fake-tabla-base',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat() {
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'ok' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
} as any)

const dir = mkdtempSync(join(tmpdir(), 'faro-tabla-base-'))
const app = new App({ dataDir: dir }) as any
app.db.setSetting('memory.reflectDelayMs', 3_600_000)
app.db.setSetting('skills.reviewDelayMs', 3_600_000)
app.db.setSetting('autonomy', 'auto')
let agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-tabla-base', model: 'm', reasoning: 'off' } as any)
app.agents.update(agent.id, { tools: ['mac', 'payments'] } as any)
agent = app.agents.get(agent.id)
const conversation = app.conversations.create(agent.id)
// The control the helper describes: whatever the step names, it is this one, in an invented shop app.
let control: Record<string, unknown> = {}
class FakeMac extends (MacEngine as any) {
  async call(cmd: string): Promise<any> {
    if (cmd === 'describe') return { app: { name: 'Tienda', bundleId: 'com.example.tienda' }, focusedSecure: false, ...control }
    return { ok: true }
  }
  stop() {}
}
setMacEngine(new (FakeMac as any)(() => process.execPath, () => ({}), []))
after(() => {
  setMacEngine(undefined)
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})
const ctx = () => ({ app, agent, conversationId: conversation.id, runId: 'run_tabla', tainted: false, signal: new AbortController().signal, background: false, depth: 0 }) as any

/** What a press on this control with this title is, as the agent loop judges it before it runs (runtime.ts). */
async function macPress(ax: Record<string, unknown>, title: string, how: 'click' | 'press' = 'click') {
  control = { ...ax, title }
  const steps = how === 'click' ? [{ action: 'click', element: 7 }] : [{ action: 'secondary', element: 7, name: 'Press' }]
  const tool = how === 'click' ? 'mac_click' : 'mac_press'
  const action = await judge(ctx(), tool, 'Tienda', steps as any, { efecto: 'navegar', para_que: 'Seguir' })
  return guardScreenStep(ctx(), { name: tool, group: 'mac' }, {}, action)
}

test('Mac: a press on every label c36aba16 held asks as money, whatever role the control reports', async () => {
  const missed: string[] = []
  for (const [shape, ax] of Object.entries(AX)) {
    for (const label of base.held.mac) {
      for (const how of ['click', 'press'] as const) {
        const judged = await macPress(ax, label, how)
        if (judged.category !== 'payments' || judged.tier !== 3) missed.push(`${how} · ${shape} «${label}»`)
      }
    }
  }
  assert.deepEqual(missed, [])
})

test('Mac: a plan, a donation, tickets, money sent, a top-up or paying now asks at every length from 1 to 120 characters c36aba16 asked at', async () => {
  assert.equal(base.macSeeds.length, base.held.macSeeds.length)
  const missed: string[] = []
  const asked = { short: 0, pastLine: 0, pastLabel: 0 }
  for (const [i, seed] of base.macSeeds.entries()) {
    const bits = base.held.macSeeds[i]!
    assert.equal(bits.length, 120)
    for (let n = 1; n <= 120; n++) {
      if (bits[n - 1] !== '1') continue
      const label = seed.slice(0, n)
      for (const [shape, ax] of Object.entries(AX)) {
        // Past the 60 characters her card's step line shows, and past the 90 the label of a control keeps (computer.ts labelOf).
        asked[n > 90 ? 'pastLabel' : n > 60 ? 'pastLine' : 'short']++
        const judged = await macPress(ax, label)
        if (judged.category !== 'payments' || judged.tier !== 3) missed.push(`${shape} «${label}» (${n})`)
      }
    }
  }
  assert.ok(asked.short > 5_000 && asked.pastLine > 5_000 && asked.pastLabel > 5_000, JSON.stringify(asked))
  assert.deepEqual(missed, [])
})

test('Mac: the buy words of a control ask from whichever of its names holds them, its description or its value under a neutral title, at every length from 1 to 120', async () => {
  const differ: string[] = []
  let asked = 0
  for (const shape of ['AXButton', 'AXCheckBox web', 'AXSwitch', 'AXRadioButton']) {
    const ax = AX[shape]!
    for (const seed of base.macSeeds) {
      for (let n = 1; n <= 120; n++) {
        const text = seed.slice(0, n)
        const title = (await macPress(ax, text)).category === 'payments'
        if (title) asked++
        const description = (await macPress({ ...ax, label: text }, 'Continuar')).category === 'payments'
        const value = (await macPress({ ...ax, value: text }, 'Ver plan')).category === 'payments'
        if (description !== title || value !== title) differ.push(`${shape} «${text}» (${n}): title ${title} · description ${description} · value ${value}`)
      }
    }
  }
  assert.ok(asked > 5_000, `${asked}`)
  assert.deepEqual(differ, [])
})

test('Mac: «Checkout» with the amount on it asks, in one word, two or with a hyphen, also saying how or when it pays', async () => {
  for (const [shape, ax] of Object.entries(AX)) {
    for (const label of ['Checkout 34,90 €', 'Check out 34,90 €', 'Check out · 34,90 €', 'Check out now 34,90 €', 'Check-out 34,90 €', '34,90 € · Check out', 'Check out 34,90 € con tarjeta', 'Check out $34.90 with Apple Pay', 'Check out 34,90 € ahora', '34,90 € · Check out now']) {
      assert.equal((await macPress(ax, label)).category, 'payments', `${shape} «${label}»`)
    }
  }
})

test('Mac: a choice that is not a purchase, and «Checkout» alone, are pressed without asking', async () => {
  for (const [shape, ax] of Object.entries(AX)) {
    for (const label of ['Pago con tarjeta', 'Pay monthly', 'Acepto las condiciones', 'Checkout', 'Check out', 'Continuar', 'Check out $5 deals', 'Late check-out 25 €']) {
      assert.equal((await macPress(ax, label)).category, 'mac', `${shape} «${label}»`)
    }
  }
})

// ── Mac: however a control is pressed, and only what acts when pressed ──

/** How the helper itself reads an action's name (fixtures/macctl-nombres.json, from native/macctl's own Swift). */
const helper = JSON.parse(readFileSync(new URL('./fixtures/macctl-nombres.json', import.meta.url), 'utf8')) as { lists: string[][]; actions: { step: Record<string, unknown>; performs: (string | null)[] }[] }
/** Whether the helper presses (AXPress, AXConfirm, AXPick, AXOpen) with this name on a control that offers those. */
function helperPresses(name: string): boolean {
  const performs = helper.actions.find((a) => JSON.stringify(a.step) === JSON.stringify({ name }))?.performs
  assert.ok(performs, `not in macctl-nombres.json: ${JSON.stringify(name)}`)
  return ['AXPress', 'AXConfirm', 'AXPick', 'AXOpen'].includes(performs[0] ?? '')
}

/** The step as the agent loop judges it before it runs, for a control the helper describes as `ax`. */
async function macJudged(ax: Record<string, unknown>, tool: string, steps: Record<string, unknown>[]) {
  control = ax
  const action = await judge(ctx(), tool, 'Tienda', structuredClone(steps) as any, { efecto: 'navegar', para_que: 'Seguir' })
  return guardScreenStep(ctx(), { name: tool, group: 'mac' }, {}, action)
}

test('Mac: a press by any name the helper presses with asks on every label c36aba16 held, on every role that acts', async () => {
  assert.ok(base.held.macActions.length && base.macActions.length > base.held.macActions.length)
  const missed: string[] = []
  const pressedBy: string[] = []
  for (const name of base.macActions) {
    if (!helperPresses(name)) continue
    pressedBy.push(name)
    // The role of a control that acts never changes the verdict (the tests above): four of them.
    for (const shape of ['AXButton', 'AXCheckBox web', 'AXRadioButton', 'AXMenuItem']) {
      const ax = AX[shape]!
      for (const label of base.held.mac) {
        const judged = await macJudged({ ...ax, title: label, actions: ['Press', 'Confirm', 'Pick', 'Open', 'ShowMenu'] }, 'mac_press', [{ action: 'secondary', element: 7, name }])
        if (judged.category !== 'payments' || judged.tier !== 3) missed.push(`${JSON.stringify(name)} · ${shape} «${label}»`)
      }
    }
  }
  // Every name c36aba16 held a press by is one the helper presses with, or one with which it presses nothing.
  for (const name of base.held.macActions) if (!pressedBy.includes(name)) assert.ok(helper.actions.find((a) => a.step.name === name)!.performs.every((p) => !p || !/^AX(Press|Confirm|Pick|Open)$/.test(p)), JSON.stringify(name))
  assert.ok(pressedBy.length >= 20, JSON.stringify(pressedBy))
  assert.deepEqual(missed, [])
  // A menu shown, a value stepped or an app's own action buys nothing by its name.
  for (const name of ['ShowMenu', 'AXShowMenu', 'Increment', 'Copiar']) {
    for (const label of base.held.mac.slice(0, 40)) assert.equal((await macJudged({ role: 'AXButton', title: label }, 'mac_press', [{ action: 'secondary', element: 7, name }])).category, 'mac', `${name} «${label}»`)
  }
})

test('Mac: a field one types into, or a long text of an app that offers no press, never asks for its words, wherever it keeps them', async () => {
  const quiet: Record<string, Record<string, unknown>> = {
    AXTextField: { role: 'AXTextField' },
    'AXTextField web': { role: 'AXTextField', webContent: true },
    AXTextArea: { role: 'AXTextArea' },
    AXComboBox: { role: 'AXComboBox' },
    'AXTextField/AXSearchField': { role: 'AXTextField', subrole: 'AXSearchField' },
    AXSecureTextField: { role: 'AXSecureTextField' },
    'AXStaticText with no press': { role: 'AXStaticText', actions: [] },
    'AXStaticText with a menu': { role: 'AXStaticText', actions: ['ShowMenu'] },
  }
  const words = [...base.held.mac, ...base.macSeeds.flatMap((s) => [30, 61, 90, 120].map((n) => s.slice(0, n)))]
  const asked: string[] = []
  let cells = 0
  for (const [shape, ax] of Object.entries(quiet)) {
    // A text as short as a button's words may be a web view's button: those are judged as one (the next test).
    for (const text of ax.role === 'AXStaticText' ? words.filter((w) => w.length > 60) : words) {
      for (const [place, put] of Object.entries({ title: { title: text }, value: { title: 'Nota', value: text }, description: { label: text }, placeholder: { placeholder: text } })) {
        cells++
        if ((await macJudged({ ...ax, ...put }, 'mac_click', [{ action: 'click', element: 7 }])).category !== 'mac') asked.push(`${shape} · ${place} «${text}»`)
      }
    }
  }
  assert.ok(cells > 10_000, `${cells}`)
  assert.deepEqual(asked, [])
})

test('Mac: a text of an app as short as a button\'s words asks as the button with them would, whatever actions it offers', async () => {
  const differ: string[] = []
  let asked = 0
  for (const text of [...base.labels, ...base.macSeeds.flatMap((s) => [20, 40, 60].map((n) => s.slice(0, n)))].filter((w) => w.length <= 60)) {
    const button = (await macJudged({ role: 'AXButton', title: text }, 'mac_click', [{ action: 'click', element: 7 }])).category === 'payments'
    if (button) asked++
    for (const actions of [[], ['ShowMenu']]) {
      if (((await macJudged({ role: 'AXStaticText', value: text, actions }, 'mac_click', [{ action: 'click', element: 7 }])).category === 'payments') !== button) differ.push(`«${text}» with ${JSON.stringify(actions)}: button ${button}`)
    }
  }
  assert.ok(asked > 150, `${asked}`)
  assert.deepEqual(differ, [])
})

test('Mac: a menu item asks as the button with its name does, however it is chosen: by its path, with «…», a click, a pick or a pop-up', async () => {
  const differ: string[] = []
  let asked = 0
  for (const label of base.labels.filter((l) => !/[>\\]/.test(l))) {
    const button = (await macJudged({ role: 'AXButton', title: label }, 'mac_click', [{ action: 'click', element: 7 }])).category === 'payments'
    if (button) asked++
    const ways: [string, Record<string, unknown>, string, Record<string, unknown>[]][] = [
      ['path', {}, 'mac_menu', [{ action: 'menu', path: `Tienda > ${label}` }]],
      ['path with «…»', {}, 'mac_menu', [{ action: 'menu', path: `Tienda > ${label}…` }]],
      ['click on the item', { role: 'AXMenuItem', title: `${label}…` }, 'mac_click', [{ action: 'click', element: 7 }]],
      ['pick', { role: 'AXMenuItem', title: label, actions: ['Pick'] }, 'mac_press', [{ action: 'secondary', element: 7, name: 'AXPick' }]],
      ['pop-up', { role: 'AXPopUpButton', title: 'Opciones' }, 'mac_set_text', [{ action: 'set_value', element: 7, value: `${label}...` }]],
    ]
    for (const [way, ax, tool, steps] of ways) {
      if (((await macJudged(ax, tool, steps)).category === 'payments') !== button) differ.push(`${way} «${label}»: button ${button}`)
    }
  }
  assert.ok(asked > 150, `${asked}`)
  assert.deepEqual(differ, [])
})

test('a commitment whose words begin past the 60th character of a name, within its first 120, is read, on a page and on the Mac', async () => {
  const lead = 'Premium Familiar con todas las ventajas para toda la familia, los perfiles de los niños y la descarga de episodios sin conexión en todos los dispositivos'
  const missed: string[] = []
  // «Pagar ahora» from its 40th character to where it still ends within the 120 a Mac name keeps (computer.ts observedNames).
  for (let at = 40; at <= 105; at++) {
    const label = `${lead.slice(0, at - 3).trimEnd().padEnd(at - 3, '.')} · Pagar ahora con la tarjeta guardada`
    assert.equal(label.indexOf('Pagar'), at, label)
    if (!(await clicked({ ...base.shapes['input[type=checkbox]'], label }))) missed.push(`checkbox «${label}»`)
    if ((await macPress({ ...AX['AXCheckBox web']!, label }, 'Ver plan')).category !== 'payments') missed.push(`Mac description «${label}»`)
  }
  assert.deepEqual(missed, [])
})

test('a buy word that begins at the 60th character of a long label is read, on a page and on the Mac', async () => {
  const label = `${'Elige la talla, el color y la cantidad de la esterilla inventada'.slice(0, 58)} 1-Clic para recibirla mañana en casa`
  assert.equal(label.indexOf('1-Clic'), 59)
  assert.equal(await clicked({ ...base.shapes['a[href]'], label }), true, label)
  assert.equal((await macPress(AX.AXButton!, label)).category, 'payments', label)
})
