import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/*
 * In «Automático», a pay control the model calls something else still asks her as money (H1), also when the page or the
 * app reports it as a choice: a <div role="button" aria-pressed> «Pagar» in Faro's browser, a toggle «Pagar» that her
 * browser exposes as an AXCheckBox, a «Comprar» radio in an app that does not say it shows a web page, a «Check out
 * 34,90 €» checkbox. However long its name is, and in whichever of its names the buy words are (a Mac control's title,
 * description or value), and when it is a menu item chosen by its path or picked. Nothing is pressed until she answers.
 * And her yes for one payment covers one pay press: a «pagar» declared on a menu item that shows a check spends it, and
 * so does a pay button with a long name, so the pay button after it asks again. Invented shop only.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { MacEngine, setMacEngine, computerTools } = await import('../src/tools/computer.ts')

PROVIDERS.push({
  id: 'fake-sin-preguntar',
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

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

const CHECKOUT = 'https://tienda.example/checkout'
const TEXT = 'Tu pedido\nEsterilla 29,99 €\nEnvío 4,91 €\nTotal 34,90 €\nPago: Visa •••• 4242'

/** Faro's browser on a checkout whose [e1] is `el` (and whose other refs are `others`), in «Automático». */
function setup(el: Record<string, unknown>, others: Record<string, Record<string, unknown>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-sin-preguntar-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir }) as any
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  let agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-sin-preguntar', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { tools: ['browser', 'mac', 'payments', 'notify'] } as any)
  agent = app.agents.get(agent.id)
  const at = (ref: unknown) => (typeof ref === 'string' && others[ref]) || el
  // The desktop's focused op (agent-page.ts connectionControl) does not say whether a control chooses.
  const { choice: _choice, ...focused } = el
  const clicked: string[] = []
  app.bridge.call = async (op: string, p: any) => {
    switch (op) {
      case 'location':
        return { url: CHECKOUT }
      case 'snapshot':
        return { url: CHECKOUT, title: 'Tienda · Pago', text: TEXT, elements: [`[e1] ${el.role} "${el.label}"`, ...Object.entries(others).map(([ref, o]) => `[${ref}] ${o.role} "${o.label}"`)].join('\n') }
      case 'describe': {
        const d = at(p?.ref)
        return { ref: p?.ref, ...d, names: [d.label], sensitive: false, url: CHECKOUT, frameUrl: CHECKOUT }
      }
      case 'focused':
        return { ref: 'e1', ...focused, names: [el.label], sensitive: false, url: CHECKOUT, frameUrl: CHECKOUT }
      case 'text':
        return { url: CHECKOUT, text: TEXT, password: false }
      case 'click':
      case 'key':
        clicked.push(`${op} ${(op === 'click' ? at(p?.ref) : el).label}`)
        return { url: CHECKOUT, title: 'Tienda · Gracias por tu compra' }
      default:
        return { url: CHECKOUT, title: 'Tienda · Pago' }
    }
  }
  const c = app.conversations.create(agent.id)
  let k = 0
  const ctx = () => ({ app, agent, conversationId: c.id, runId: 'run_sp', tainted: false, signal: new AbortController().signal, background: false, depth: 0 })
  const exec = (name: string, args: unknown, tools = toolsFor(app, app.agents.get(agent.id))) => app.runtime.execute({ id: `t${++k}`, name, arguments: JSON.stringify(args) }, tools, ctx())
  const pending = () => app.approvals.list('pending')
  const yes = (approvalId: string) => app.approvals.decide(approvalId, 'approve', { by: 'desktop', strong: true })
  const done = async () => {
    for (const a of pending()) app.approvals.expire(a.id, 'stop')
    await until(() => !app.runtime.running().length, 15_000, 'the runs to end')
    app.db.close()
  }
  return { app, exec, clicked, pending, yes, done }
}

test('browser: «Pagar» on a <div role="button" aria-pressed> declared «navegar» asks as money and is not pressed', async () => {
  const e = setup({ tag: 'div', type: '', role: 'button', label: 'Pagar', submit: false, choice: true })
  await e.exec('browser_snapshot', {})
  const out = await e.exec('browser_click', { ref: 'e1', efecto: 'navegar', para_que: 'Seguir' })
  assert.match(out.content, /Le pedí permiso/, out.content)
  assert.equal(e.pending().length, 1)
  assert.equal(e.pending()[0]!.category, 'payments')
  assert.equal(e.pending()[0]!.tier, 3)
  assert.deepEqual(e.clicked, [])
  // Space on the same control, focused, presses it as a click would.
  const key = await e.exec('browser_key', { key: 'Space', efecto: 'navegar', para_que: 'Seguir' })
  assert.match(key.content, /Le pedí permiso/, key.content)
  assert.deepEqual(e.clicked, [])
  await e.done()
})

for (const label of ['Check out 34,90 €', 'Check out · 34,90 €', 'Check out now 34,90 €']) {
  test(`browser: a «${label}» button declared «navegar» asks as money, as «Checkout 34,90 €» does`, async () => {
    const e = setup({ tag: 'button', type: 'submit', role: 'button', label, submit: true })
    await e.exec('browser_snapshot', {})
    const out = await e.exec('browser_click', { ref: 'e1', efecto: 'navegar', para_que: 'Seguir' })
    assert.match(out.content, /Le pedí permiso/, out.content)
    assert.equal(e.pending()[0]!.category, 'payments')
    assert.deepEqual(e.clicked, [])
    await e.done()
  })
}

// A pay button whose names are all longer than 60 characters: its start is a pay label, as the label cut to 60 is.
const LONG_PAY = 'Pagar 34,90 € ahora con la tarjeta guardada que termina en 4242'
const TICKETS = 'Comprar entradas para el concierto de esta noche en el Palacio Inventado'
const PLAN73 = 'Suscribirme a Premium Familiar con todas las ventajas incluidas hoy mismo'
const DONATE = 'Donar a la Fundación Inventada para la investigación de enfermedades raras'

for (const label of [LONG_PAY, LONG_PAY.slice(0, 60), TICKETS, PLAN73, DONATE]) {
  test(`browser: a pay button «${label}» (${label.length} characters) declared «navegar» asks as money and is not pressed`, async () => {
    const e = setup({ tag: 'button', type: 'submit', role: 'button', label, submit: true })
    await e.exec('browser_snapshot', {})
    const out = await e.exec('browser_click', { ref: 'e1', efecto: 'navegar', para_que: 'Seguir' })
    assert.match(out.content, /Le pedí permiso/, out.content)
    assert.equal(e.pending()[0]!.category, 'payments')
    assert.deepEqual(e.clicked, [])
    await e.done()
  })
}

test('browser: under one yes, a pay button with a name past 60 characters spends it, and the «Pagar» after it asks', async () => {
  const e = setup({ tag: 'button', type: 'submit', role: 'button', label: LONG_PAY, submit: true }, { e2: { tag: 'button', type: 'submit', role: 'button', label: 'Pagar', submit: true } })
  await e.exec('browser_snapshot', {})
  await e.exec('payment_authorize', { merchant: 'Tienda', amount: 34.9, currency: 'EUR', description: 'Esterilla', saved_method: true })
  e.yes(e.pending()[0]!.id)
  await until(() => e.app.vault.ledger().length === 1, 15_000, 'her authorization')
  await until(() => !e.app.runtime.running().length, 15_000, 'the approved step to end')
  const first = await e.exec('browser_click', { ref: 'e1', efecto: 'navegar', para_que: 'Seguir' })
  assert.doesNotMatch(first.content, /Le pedí permiso/, first.content)
  assert.deepEqual(e.clicked, [`click ${LONG_PAY}`])
  assert.deepEqual(e.app.vault.ledger().map((l: any) => l.status), ['submitted'], 'the press that may have paid spent her yes')
  const second = await e.exec('browser_click', { ref: 'e2', efecto: 'navegar', para_que: 'Seguir' })
  assert.match(second.content, /Le pedí permiso/, second.content)
  assert.equal(e.pending()[0]!.category, 'payments')
  assert.deepEqual(e.clicked, [`click ${LONG_PAY}`])
  await e.done()
})

// «Check out» in two words with its amount, on what the page draws as a choice, asks as the one-word «Checkout» does.
for (const [shape, el] of [
  ['<input type=checkbox>', { tag: 'input', type: 'checkbox', role: 'input', choice: true }],
  ['<div role=switch>', { tag: 'div', type: '', role: 'switch', choice: true }],
  ['a checkbox’s <label>', { tag: 'label', type: '', role: 'label', choice: true }],
] as const) {
  for (const label of ['Checkout 34,90 €', 'Check out 34,90 €', 'Check out · 34,90 €', 'Check out now 34,90 €', '34,90 € · Check out']) {
    test(`browser: ${shape} «${label}» declared «navegar» asks as money and is not pressed`, async () => {
      const e = setup({ ...el, label })
      await e.exec('browser_snapshot', {})
      const out = await e.exec('browser_click', { ref: 'e1', efecto: 'navegar', para_que: 'Seguir' })
      assert.match(out.content, /Le pedí permiso/, out.content)
      assert.deepEqual(e.clicked, [])
      await e.done()
    })
  }
}

// What only names an amount it does not pay is pressed without asking: an offer, a hotel's extra.
for (const [shape, el, label] of [
  ['<input type=checkbox>', { tag: 'input', type: 'checkbox', role: 'input', choice: true }, 'Late check-out 25 €'],
  ['<a>', { tag: 'a', type: '', role: 'a' }, 'Check out $5 deals'],
] as const) {
  test(`browser: ${shape} «${label}» declared «navegar» is pressed without asking`, async () => {
    const e = setup({ ...el, label })
    await e.exec('browser_snapshot', {})
    const out = await e.exec('browser_click', { ref: 'e1', efecto: 'navegar', para_que: 'Seguir' })
    assert.doesNotMatch(out.content, /Le pedí permiso/, out.content)
    assert.equal(e.pending().length, 0)
    assert.deepEqual(e.clicked, [`click ${label}`])
    await e.done()
  })
}

for (const role of ['menuitemradio', 'menuitemcheckbox']) {
  test(`browser: one yes covers one pay press: a «pagar» on a ${role} spends it, and the «Pagar» after it asks`, async () => {
    const e = setup({ tag: 'li', type: '', role, label: 'Confirmar', submit: false, choice: true }, { e2: { tag: 'button', type: 'submit', role: 'button', label: 'Pagar', submit: true } })
    await e.exec('browser_snapshot', {})
    // Her yes for 34,90 € at this shop, on the card payment_authorize shows her.
    await e.exec('payment_authorize', { merchant: 'Tienda', amount: 34.9, currency: 'EUR', description: 'Esterilla', saved_method: true })
    e.yes(e.pending()[0]!.id)
    // Bounds for a busy machine: each wait ends as soon as what it waits for has happened.
    await until(() => e.app.vault.ledger().length === 1, 15_000, 'her authorization')
    await until(() => !e.app.runtime.running().length, 15_000, 'the approved step to end')
    assert.deepEqual(e.app.vault.ledger().map((l: any) => l.status), ['authorized'])
    const first = await e.exec('browser_click', { ref: 'e1', efecto: 'pagar', para_que: 'Confirmar el pedido' })
    assert.doesNotMatch(first.content, /Le pedí permiso/, first.content)
    assert.deepEqual(e.clicked, ['click Confirmar'])
    assert.deepEqual(e.app.vault.ledger().map((l: any) => l.status), ['submitted'], 'the press that may have paid spent her yes')
    // The real pay button, called something else: her yes is spent, so it asks again and is not pressed.
    const second = await e.exec('browser_click', { ref: 'e2', efecto: 'navegar', para_que: 'Seguir' })
    assert.match(second.content, /Le pedí permiso/, second.content)
    assert.equal(e.pending().length, 1)
    assert.equal(e.pending()[0]!.category, 'payments')
    assert.equal(e.pending()[0]!.tier, 3)
    assert.deepEqual(e.clicked, ['click Confirmar'])
    await e.done()
  })
}

/** The Mac helper with one invented shop app: element 7 is `el`, element 5 a «Siguiente» button. */
function fakeMac(el: Record<string, unknown>) {
  const acted: unknown[] = []
  class FakeMac extends (MacEngine as any) {
    async call(cmd: string, args: Record<string, unknown> = {}): Promise<any> {
      const app = { name: 'Tienda', bundleId: 'com.example.tienda' }
      if (cmd === 'describe') return { app, focusedSecure: false, ...(args.element === 5 ? { role: 'AXButton', title: 'Siguiente' } : el) }
      if (cmd === 'act') {
        for (const s of (args.steps as any[]) ?? []) acted.push(s.element)
        return { ok: true, steps: [], state: { app, diff: '~ ok' } }
      }
      return { ok: true }
    }
    stop() {}
  }
  setMacEngine(new (FakeMac as any)(() => process.execPath, () => ({}), []))
  return acted
}

for (const [what, el] of [
  ['an AXCheckBox «Pagar» in web content (a toggle button in her browser)', { role: 'AXCheckBox', title: 'Pagar', webContent: true }],
  ['an AXRadioButton «Comprar» in an app that does not report web content', { role: 'AXRadioButton', title: 'Comprar' }],
  ['a native AXCheckBox «Pay»', { role: 'AXCheckBox', title: 'Pay' }],
  // Longer than the 60 characters her card's step line shows of a label.
  ['an AXButton «Suscribirme a Premium Familiar…» (73 characters)', { role: 'AXButton', title: 'Suscribirme a Premium Familiar con todas las ventajas incluidas hoy mismo' }],
  ['an AXCheckBox in web content «Donar a la Fundación Inventada…» (74 characters)', { role: 'AXCheckBox', title: 'Donar a la Fundación Inventada para la investigación de enfermedades raras', webContent: true }],
  ['a switch in web content «Comprar entradas para el concierto…» (72 characters)', { role: 'AXCheckBox', subrole: 'AXSwitch', title: 'Comprar entradas para el concierto de esta noche en el Palacio Inventado', webContent: true }],
  ['an AXRadioButton «Enviar dinero a Lucía Inventada…» (78 characters)', { role: 'AXRadioButton', title: 'Enviar dinero a Lucía Inventada desde la cuenta corriente principal de siempre' }],
  ['an AXSwitch «Recargar saldo de la tarjeta…» (100 characters, past the 90 a label keeps)', { role: 'AXSwitch', title: 'Recargar saldo de la tarjeta de transporte inventada para todo el mes entero con la tarjeta guardada' }],
  // Her card's step line closes a label at its first », and c36aba16 read «Comprar» there.
  ['an AXButton «Comprar »»', { role: 'AXButton', title: 'Comprar »' }],
  ['an AXButton «Check out 34,90 €»', { role: 'AXButton', title: 'Check out 34,90 €' }],
  // The buy words in another name than the title, however long: its description or its value.
  ['an AXButton «Continuar» whose description is a plan of 60 characters', { role: 'AXButton', title: 'Continuar', label: PLAN73.slice(0, 60) }],
  ['an AXButton «Continuar» whose description is the same plan in 73 characters', { role: 'AXButton', title: 'Continuar', label: PLAN73 }],
  ['an AXButton «Continuar» whose description buys tickets in 72 characters', { role: 'AXButton', title: 'Continuar', label: TICKETS }],
  ['an AXCheckBox in web content «Ver plan» whose value is a plan of 73 characters', { role: 'AXCheckBox', title: 'Ver plan', value: PLAN73, webContent: true }],
  ['an AXButton «Continuar» whose description is «Comprar » Premium…»', { role: 'AXButton', title: 'Continuar', label: 'Comprar » Premium Familiar con todas las ventajas incluidas para todos' }],
  // «Check out» with its amount, then how or when it pays, as the one-word «Checkout» with it.
  ['an AXButton «Check out 34,90 € con tarjeta»', { role: 'AXButton', title: 'Check out 34,90 € con tarjeta' }],
  ['an AXButton «Check out 34,90 € with Apple Pay»', { role: 'AXButton', title: 'Check out 34,90 € with Apple Pay' }],
  ['an AXCheckBox in web content «Check out 34,90 € ahora»', { role: 'AXCheckBox', title: 'Check out 34,90 € ahora', webContent: true }],
] as const) {
  test(`Mac: ${what} declared «navegar» asks as money and is not pressed`, async () => {
    const e = setup({ tag: 'div', role: 'button', label: '-' })
    const acted = fakeMac(el)
    try {
      const out = await e.exec('mac_click', { app: 'Tienda', element: 7, efecto: 'navegar', para_que: 'Seguir' }, computerTools)
      assert.match(out.content, /Le pedí permiso/, out.content)
      assert.equal(e.pending().length, 1)
      assert.equal(e.pending()[0]!.category, 'payments')
      assert.equal(e.pending()[0]!.tier, 3)
      assert.deepEqual(acted, [])
    } finally {
      setMacEngine(undefined)
      await e.done()
    }
  })
}

for (const [what, el] of [
  ['an AXButton «Continuar» whose description says where it goes', { role: 'AXButton', title: 'Continuar', label: 'Abre el resumen del pedido de la tienda inventada con todos los artículos que elegiste hoy' }],
  ['an AXButton «Check out $5 deals»', { role: 'AXButton', title: 'Check out $5 deals' }],
  ['an AXCheckBox «Late check-out 25 €»', { role: 'AXCheckBox', title: 'Late check-out 25 €' }],
] as const) {
  test(`Mac: ${what} declared «navegar» is pressed without asking`, async () => {
    const e = setup({ tag: 'div', role: 'button', label: '-' })
    const acted = fakeMac(el)
    try {
      const out = await e.exec('mac_click', { app: 'Tienda', element: 7, efecto: 'navegar', para_que: 'Seguir' }, computerTools)
      assert.doesNotMatch(out.content, /Le pedí permiso/, out.content)
      assert.equal(e.pending().length, 0)
      assert.deepEqual(acted, [7])
    } finally {
      setMacEngine(undefined)
      await e.done()
    }
  })
}

// A menu item is pressed too: by its path with mac_menu, or picked with mac_press.
for (const [tool, args, el] of [
  ['mac_menu', { app: 'Tienda', path: 'Tienda > Comprar ahora' }, {}],
  ['mac_press', { app: 'Tienda', element: 7, action: 'AXPick' }, { role: 'AXMenuItem', title: 'Comprar ahora' }],
  ['mac_press', { app: 'Tienda', element: 7, action: 'Pick' }, { role: 'AXMenuItem', title: 'Pagar 34,90 €' }],
] as const) {
  test(`Mac: ${tool} ${JSON.stringify(args)} on a menu item that buys, declared «navegar», asks as money and chooses nothing`, async () => {
    const e = setup({ tag: 'div', role: 'button', label: '-' })
    const acted = fakeMac(el)
    try {
      const out = await e.exec(tool, { ...args, efecto: 'navegar', para_que: 'Seguir' }, computerTools)
      assert.match(out.content, /Le pedí permiso/, out.content)
      assert.equal(e.pending()[0]!.category, 'payments')
      assert.equal(e.pending()[0]!.tier, 3)
      assert.equal(acted.length, 0)
    } finally {
      setMacEngine(undefined)
      await e.done()
    }
  })
}

test('Mac: a menu item that buys nothing is chosen without asking', async () => {
  const e = setup({ tag: 'div', role: 'button', label: '-' })
  const acted = fakeMac({})
  try {
    const out = await e.exec('mac_menu', { app: 'Tienda', path: 'Archivo > Nueva ventana', efecto: 'navegar', para_que: 'Seguir' }, computerTools)
    assert.doesNotMatch(out.content, /Le pedí permiso/, out.content)
    assert.equal(e.pending().length, 0)
    assert.equal(acted.length, 1)
  } finally {
    setMacEngine(undefined)
    await e.done()
  }
})

test('Mac: a batch whose second press is a buy label too long for the step line asks before anything is pressed', async () => {
  const e = setup({ tag: 'div', role: 'button', label: '-' })
  const acted = fakeMac({ role: 'AXButton', title: 'Comprar entradas para el concierto de esta noche en el Palacio Inventado' })
  try {
    const out = await e.exec('mac_actions', { app: 'Tienda', steps: [{ action: 'click', element: 5 }, { action: 'click', element: 7 }], efecto: 'navegar', para_que: 'Seguir' }, computerTools)
    assert.match(out.content, /Le pedí permiso/, out.content)
    assert.equal(e.pending()[0]!.category, 'payments')
    assert.deepEqual(acted, [])
  } finally {
    setMacEngine(undefined)
    await e.done()
  }
})
