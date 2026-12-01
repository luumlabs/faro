// Writes compras-c36aba16.json: what the purchase guard of c36aba16 (the tree of 17 Nov) held, judged by that commit's
// own server/src/agents/step-guards.ts, so compras-tabla-base.test.ts holds today's guard to it without the history at
// hand. Run from server/ in a clone with that commit: node test/fixtures/compras-c36aba16.gen.mjs
// Shops, people and labels are invented.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const src = fileURLToPath(new URL('../../src/', import.meta.url))
// That commit's step-guards.ts, its imports pointed at this tree (they only name types, effects and the language).
const text = execFileSync('git', ['show', 'c36aba16:server/src/agents/step-guards.ts'], { cwd: here, encoding: 'utf8' }).replace(/'\.\.\/(gate|tools|i18n)\//g, (_m, d) => `'${src}${d}/`)
const dir = mkdtempSync(join(tmpdir(), 'faro-c36aba16-'))
writeFileSync(join(dir, 'step-guards.ts'), text)
const base = await import(join(dir, 'step-guards.ts'))
rmSync(dir, { recursive: true, force: true })

const checkout = 'Tu pedido\nEsterilla de yoga 29,99 €\nEnvío 4,91 €\nTotal 34,90 €\nPago: Visa •••• 4242'
const site = 'tienda.example'
const shapes = {
  'button[type=submit]': { tag: 'button', type: 'submit', role: 'button', submit: true },
  'button[type=button]': { tag: 'button', type: 'button', role: 'button' },
  'input[type=submit]': { tag: 'input', type: 'submit', role: 'button', submit: true },
  'a[href]': { tag: 'a', role: 'a' },
  'div[role=button]': { tag: 'div', role: 'button' },
  'div[role=button][aria-pressed]': { tag: 'div', role: 'button', choice: true },
  'span[role=button][aria-pressed]': { tag: 'span', role: 'button', choice: true },
  'div[role=button] > input[type=checkbox]': { tag: 'div', role: 'button', choice: true },
  'div[role=BUTTON][aria-pressed]': { tag: 'div', role: 'BUTTON', choice: true },
  'div[role=link][aria-pressed]': { tag: 'div', role: 'link', choice: true },
  'li[role=menuitem][aria-checked]': { tag: 'li', role: 'menuitem', choice: true },
  'li[role=menuitemradio][aria-checked]': { tag: 'li', role: 'menuitemradio', choice: true },
  'li[role=menuitemcheckbox][aria-checked]': { tag: 'li', role: 'menuitemcheckbox', choice: true },
  'div[role="button checkbox"][aria-pressed]': { tag: 'div', role: 'button checkbox', choice: true },
  'div[role=tab][aria-selected]': { tag: 'div', role: 'tab', choice: true },
  'div[aria-pressed] (no role)': { tag: 'div', role: 'div', choice: true },
  summary: { tag: 'summary', role: 'summary' },
  'div[role=checkbox][aria-checked]': { tag: 'div', role: 'checkbox', choice: true },
  'div[role=switch][aria-checked]': { tag: 'div', role: 'switch', choice: true },
  'div[role=radio][aria-checked]': { tag: 'div', role: 'radio', choice: true },
  'li[role=option][aria-selected]': { tag: 'li', role: 'option', choice: true },
  'input[type=checkbox]': { tag: 'input', type: 'checkbox', role: 'input', choice: true },
  'input[type=radio]': { tag: 'input', type: 'radio', role: 'input', choice: true },
  'label[for=checkbox]': { tag: 'label', role: 'label', choice: true },
}

// Plans, donations, tickets, money sent, top-ups and paying now, long enough to be cut at every length up to 120.
const seeds = [
  'Suscribirme a Premium Familiar con todas las ventajas incluidas hoy mismo y para siempre en todos los dispositivos de casa',
  'Mejorar a Premium y disfrutar sin anuncios de todas las funciones nuevas de la aplicación inventada durante el año entero',
  'Upgrade to Pro and unlock every feature of the invented app for your whole family on all of your devices at home today ok',
  'Start my subscription to the invented magazine with unlimited articles, the weekly newsletter and the printed edition too',
  'Donar a la Fundación Inventada para la investigación de enfermedades raras y la ayuda a familias de todo el país este año',
  'Donate to the Invented Foundation for rare disease research and to help families across the whole country this year now!',
  'Comprar entradas para el concierto de esta noche en el Palacio Inventado con acceso preferente y aparcamiento para dos ok',
  "Buy tickets for tonight's show at the Invented Hall with priority access and parking for two people included in the price",
  'Enviar dinero a Lucía Inventada desde la cuenta corriente principal de siempre con el concepto de la cena del sábado ayer',
  'Send money to Leo Invented from the usual main checking account with the note for last Saturday dinner at the place, ok?',
  'Confirmar transferencia a Marta Inventada de la cuenta principal por el alquiler del mes de noviembre y los gastos de luz',
  'Recargar saldo de la tarjeta de transporte inventada para todo el mes entero con la tarjeta guardada que termina en 4242',
  'Añadir saldo al monedero de la aplicación inventada para pagar el aparcamiento de la calle durante todo el mes que viene',
  'Top up the balance of the invented transport card for the whole month with the saved card ending in the usual digits, ok',
  'Pagar ahora con la tarjeta guardada el pedido de la tienda inventada que incluye la esterilla y el envío urgente hoy mismo',
  'Comprar ya el pack familiar de la tienda inventada con la esterilla, los bloques y la correa de yoga incluidos en él hoy',
  'Realizar pedido de la esterilla de yoga y los bloques de corcho de la tienda inventada con envío urgente a casa hoy mismo',
  'Place your order for the yoga mat and the cork blocks from the invented shop with express delivery to your home today ok',
  'Comprar » Premium Familiar con todas las ventajas incluidas para todos los miembros de la casa durante el año entero ya mismo',
  'Pagar » con la tarjeta guardada que termina en los cuatro números de siempre el pedido completo de la tienda de hoy mismo',
].map((s) => {
  if (s.length < 120) throw new Error(`seed shorter than 120 characters: ${s}`)
  return s.slice(0, 120)
})

const labels = [
  ...['Pagar', 'Pay', 'Pagar ahora', 'Pay now', 'Pagar 34,90 €', 'Pay €34.90', 'Pagar con Apple Pay', 'Pay with PayPal', 'Comprar', 'Comprar ya', 'Buy', 'Buy now', 'Purchase', 'Comprar con 1-Clic', 'Comprar entradas', 'Buy tickets', 'Realizar pedido', 'Place order', 'Place your order', 'Confirmar pedido', 'Confirm order', 'Confirmar compra', 'Confirmar y pagar', 'Confirm and pay', 'Complete purchase', 'Finalizar compra', 'Pide ya', 'Pedir 18,40 €', 'Suscribirme', 'Subscribe', 'Start subscription', 'Upgrade now', 'Mejorar a Premium', 'Contratar', 'Donar', 'Donate', 'Checkout', 'Check out', 'Reservar ahora', 'Book now', 'Completar reserva', 'Alquilar por 3,99 €', '4,99 €', 'Enviar dinero', 'Confirmar transferencia', 'Recargar saldo', 'Autorizar pago', 'Confirm payment', 'Submit payment', 'Pago con tarjeta', 'Pay monthly', 'Continuar', 'Siguiente', 'Finalizar', 'Confirmar', 'Aceptar', 'OK', 'Enviar', 'Listo', 'Sí', 'Proceed', 'Continue', 'Acepto las condiciones'],
  // A » closes the label on her card's step line, and c36aba16 read the label there.
  ...['Comprar »', 'Pagar »', 'Pay »', 'Buy now »', 'Comprar»', '» Comprar', 'Comprar » Premium', 'Comprar ›', 'Pagar →'],
  // «Checkout» and «Check out», alone, with the amount, and with a dot, a bullet, a bar or a dash between.
  ...['Checkout now', 'Checkout 34,90 €', 'Check out 34,90 €', 'Checkout · 34,90 €', 'Check out · 34,90 €', 'Check out now 34,90 €', 'Check out – 34,90 €', 'Check out | 34,90 €', 'Checkout – 34,90 €', 'Checkout • 34,90 €', '34,90 € · Checkout', '34,90 € · Check out', 'Checkout with PayPal', 'Check out with Apple Pay'],
  ...['Pagar · 34,90 €', 'Pagar – 34,90 €', 'Comprar | 29,99 €', 'Donar • 5 €', 'Confirmar · 34,90 €', 'Pagar (34,90 €)'],
  ...['Upgrade storage', 'Comprar más tarde', 'Donate later', 'Subscribe to newsletter', 'Suscribirme a la newsletter', 'Autorizo el pago', 'Acepto y pago', 'Confirmo la compra'],
  // Long labels, cut every five characters up to the 90 a page's label has (desktop agent-browser.ts describe).
  ...seeds.flatMap((s) => Array.from({ length: 18 }, (_, i) => s.slice(0, (i + 1) * 5).trimEnd())),
]
const unique = [...new Set(labels)]

const ctxFor = (el) => ({
  conversationId: 'c_gen',
  agent: { id: 'a_gen' },
  signal: new AbortController().signal,
  app: {
    bridge: {
      async call(op) {
        if (op === 'describe' || op === 'describeAt' || op === 'focused') return { ...el, names: [el.label], url: `https://${site}/checkout` }
        if (op === 'text') return { text: checkout, url: `https://${site}/checkout` }
        return undefined
      },
    },
    vault: { activeAuthorization: () => undefined },
  },
})
const click = (label, effect, category, tier) => ({ tool: 'browser_click', category, tier, title: `Pulsar «${label}»`, details: { Sitio: site, Elemento: label }, domain: site, effect })

// Names of a Mac press (mac_press, a step of mac_actions): the ones the helper performs as AXPress, AXConfirm, AXPick
// or AXOpen however they are written, and some it performs as another action or as none (native/macctl Actions.secondary).
const macActions = ['Press', 'AXPress', ' Press', '\tPress', ' AXPress', '\tAXPress', 'Press ', 'AXPress\t', '\u{A0}Press', 'Press\u{3000}', 'Press\u{200B}', '\u{FEFF}Press', 'press', 'PRESS', 'axpress', 'AXPRESS', 'Confirm', 'AXConfirm', ' AXConfirm', 'confirm', 'Pick', 'AXPick', ' Pick', 'AXPick ', 'pick', 'Open', 'AXOpen', 'Name:Press\nTarget:0x0\nSelector:(null)', 'ShowMenu', 'AXShowMenu', 'Increment', 'Copiar', 'XPress', 'Suppress', ' axpress', 'Press\n', 'AX Press']

const held = { click: {}, declared: [], mac: [], macSeeds: [], macActions: [] }
for (const [shape, el] of Object.entries(shapes)) {
  held.click[shape] = []
  let keeps = true
  for (const label of unique) {
    const e = { ...el, label }
    if ((await base.guardScreenStep(ctxFor(e), { name: 'browser_click', group: 'browser' }, { ref: 'e1' }, click(label, 'navegar', 'browser', 1))).category === 'payments') held.click[shape].push(label)
    if ((await base.guardScreenStep(ctxFor(e), { name: 'browser_click', group: 'browser' }, { ref: 'e1' }, click(label, 'pagar', 'payments', 3))).category !== 'payments') keeps = false
  }
  if (keeps) held.declared.push(shape)
}

// On the Mac c36aba16 read the label of a press off the step line on her card (tools/computer.ts at c36aba16: labelOf
// keeps 90 characters of the title, describeStep shows 60 of them as «Pulsar «…»»), whatever the control's role.
const macHeld = async (label) => {
  const line = `Pulsar «${label.replace(/\s+/g, ' ').trim().slice(0, 90).slice(0, 60)}»`
  const action = { tool: 'mac_click', category: 'mac', tier: 1, title: 'Seguir', details: { App: 'Tienda', Paso: line }, app: 'com.example.tienda' }
  return (await base.guardScreenStep({}, { name: 'mac_click', group: 'mac' }, {}, action)).category === 'payments'
}
for (const label of unique) if (await macHeld(label)) held.mac.push(label)
for (const seed of seeds) {
  let bits = ''
  for (let n = 1; n <= 120; n++) bits += (await macHeld(seed.slice(0, n))) ? '1' : '0'
  held.macSeeds.push(bits)
}
// A press by an action's name: c36aba16's step line said «<name> en «<label>»» (describeStep) and its guard read it.
for (const name of macActions) {
  const action = { tool: 'mac_press', category: 'mac', tier: 1, title: 'Seguir', details: { App: 'Tienda', Paso: `${name} en «Comprar ya»` }, app: 'com.example.tienda' }
  if ((await base.guardScreenStep({}, { name: 'mac_press', group: 'mac' }, {}, action)).category === 'payments') held.macActions.push(name)
}

const fixture = {
  about:
    'What the purchase guard of c36aba16 held, judged by that commit\'s own step-guards.ts (compras-c36aba16.gen.mjs writes this file). ' +
    'Web, on a checkout page with a total and a saved card: held.click, per control, the labels whose click asked as money although the model declared «navegar» (Enter or Space on the control focused press it the same); ' +
    'held.declared, the controls on which an honest «pagar» stayed money whatever their label (on the others it was filling a form). ' +
    'Mac, whatever the accessibility role, judged as c36aba16 judged a press, from the step line her card shows: held.mac, the labels whose press asked as money; ' +
    'held.macSeeds, for each text of macSeeds (plans, donations, tickets, money sent, top-ups, paying now), one character per length from 1 to 120: 1 when a label of its first that many characters asked as money; ' +
    'held.macActions, the names of macActions with which a press of «Comprar ya» by its accessibility action (mac_press) asked as money.',
  checkout,
  site,
  shapes,
  labels: unique,
  macSeeds: seeds,
  macActions,
  held,
}
// A character one cannot see (a zero width space, a no-break space, an accent alone) is written as its escape.
const visible = (text) => text.replace(/[\p{Cf}\p{Mn}\p{Zl}\p{Zp}\u{A0}\u{1680}\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}]/gu, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`).join(''))
writeFileSync(new URL('./compras-c36aba16.json', import.meta.url), `${visible(JSON.stringify(fixture, null, 2))}\n`)
console.log(`compras-c36aba16.json: ${Object.keys(shapes).length} shapes × ${unique.length} labels, ${held.mac.length} Mac labels and ${seeds.length} seeds × 120 lengths`)
