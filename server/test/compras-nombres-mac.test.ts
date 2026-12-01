import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/*
 * On the Mac the money door does not depend on how a control is pressed:
 * - a press is judged by the action the helper performs for the name it is given, read as native/macctl reads it
 *   (fixtures/macctl-nombres.json, written from the helper's own Swift), and the helper is sent that one name: a «␠Press»,
 *   a «\tAXPress» or a name that is no text at all is a press, and an action the element does not offer is said to be so
 *   before anything runs;
 * - a menu item that buys asks however it is chosen: by its path (with the «…» the helper leaves out of a title, or the
 *   width it ignores), by a click, by a pick, or as the value of a pop-up or menu button;
 * - what does not act when pressed never stops a step for its words: a field one types into, a label of an app.
 * Invented shop app only.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { MacEngine, setMacEngine, computerTools } = await import('../src/tools/computer.ts')
const { isPress, macAction, menuChoice, menuItems, offersAction } = await import('../src/tools/mac-names.ts')
const { macTargetRequiresPurchase } = await import('../src/agents/step-guards.ts')

const helper = JSON.parse(readFileSync(new URL('./fixtures/macctl-nombres.json', import.meta.url), 'utf8')) as {
  lists: string[][]
  actions: { step: Record<string, unknown>; performs: (string | null)[] }[]
  menus: { query: string; title: string; chooses: string | null }[]
  paths: { path: string; items: string[] | null }[]
}

// ── The helper's own reading ──

/** An action as the helper reads it out for a reading (describe: StateText.compactRole of AXActionName.display). */
const shown = (raw: string) => {
  const name = raw.startsWith('Name:') ? raw.slice(5).split('\n')[0]!.trim() || raw : raw
  return name.startsWith('AX') ? name.slice(2) : name
}
/** What the helper performed presses: one of the actions it performs for a click, or an app's own action named so. */
const pressed = (raw: string | null) => raw !== null && isPress(shown(raw))
/** What the helper performs for a name, from its own Swift (the fixture has every name the server sends for its table). */
const performs = (name: string) => helper.actions.find((a) => JSON.stringify(a.step) === JSON.stringify({ name }))?.performs

test('a Mac action is read as the helper reads it: what it would press is a press, and the name it is sent does the same', () => {
  const wrong: string[] = []
  let presses = 0
  for (const { step, performs: before } of helper.actions) {
    const sent = macAction(step)
    // A name the helper knows by name goes as macOS spells it; any other exactly as the helper reads it.
    const after = performs(sent) ?? before
    for (const [i, list] of helper.lists.entries()) {
      const at = `${JSON.stringify(step)} sent ${JSON.stringify(sent)} with ${JSON.stringify(list)}`
      if (pressed(before[i]!)) presses++
      if (pressed(before[i]!) && !isPress(sent)) wrong.push(`the helper presses (${before[i]}) and it is not judged a press: ${at}`)
      if (after[i] !== null && pressed(after[i]!) !== isPress(sent)) wrong.push(`the helper does ${after[i]} and it is judged ${isPress(sent) ? 'a press' : 'no press'}: ${at}`)
      if (after[i] !== null && !offersAction(list.map(shown), sent)) wrong.push(`refused although the helper does ${after[i]}: ${at}`)
    }
  }
  assert.deepEqual(wrong, [])
  assert.ok(presses > 400, `${presses}`)
  // Spellings the review found pressed with no card, and names that are no text (the helper then presses AXPress).
  for (const [step, name] of [
    [{ name: ' Press' }, 'AXPress'],
    [{ name: '\tAXPress' }, 'AXPress'],
    [{ name: ' AXConfirm' }, 'AXConfirm'],
    [{ name: 'Press\u{200B}' }, 'AXPress'],
    [{ name: '\u{FEFF}Press' }, 'AXPress'],
    [{ name: 'axpress' }, 'AXPress'],
    [{ name: ' Pick' }, 'AXPick'],
    [{ name: true }, 'AXPress'],
    [{ name: {} }, 'AXPress'],
    [{ name: null, axAction: ' pick ' }, 'AXPick'],
    [{ name: 'ShowMenu', axAction: 'AXPress' }, 'AXShowMenu'],
    [{ name: 'Mover a la papelera' }, 'Mover a la papelera'],
  ] as const) {
    assert.equal(macAction(step), name, JSON.stringify(step))
  }
})

test('a menu item is judged by the title the helper chooses with that text, and a path is split as the helper splits it', () => {
  const differ: string[] = []
  let chosen = 0
  for (const { query, title, chooses } of helper.menus) {
    if (chooses === null) continue
    chosen++
    const asked = !!macTargetRequiresPurchase({ label: menuChoice(query), role: 'AXMenuItem' })
    if (asked !== !!macTargetRequiresPurchase({ label: chooses, role: 'AXMenuItem' })) differ.push(`«${query}» chooses «${title}»: judged ${asked}`)
  }
  assert.ok(chosen > 40, `${chosen}`)
  assert.deepEqual(differ, [])
  for (const { path, items } of helper.paths) assert.deepEqual(menuItems(path)?.map((x) => x.normalize('NFC')) ?? null, items?.map((x) => x.normalize('NFC')) ?? null, JSON.stringify(path))
})

// ── End to end, in «Automático» ──

PROVIDERS.push({
  id: 'fake-nombres-mac',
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

/** Faro in «Automático» with the Mac helper faked: element 7 is `el`, element 5 a «Siguiente» button; what the helper is sent is kept. */
async function mac(el: Record<string, unknown>, tool: string, args: Record<string, unknown>, shop = { name: 'Tienda', bundleId: 'com.example.tienda' }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-nombres-mac-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir }) as any
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  let agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-nombres-mac', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { tools: ['mac', 'payments'] } as any)
  agent = app.agents.get(agent.id)
  const sent: Record<string, unknown>[] = []
  class FakeMac extends (MacEngine as any) {
    async call(cmd: string, a: Record<string, unknown> = {}): Promise<any> {
      if (cmd === 'describe') return { app: shop, focusedSecure: false, ...(a.element === 5 ? { role: 'AXButton', title: 'Siguiente', actions: ['Press'] } : el) }
      if (cmd === 'act') {
        sent.push(...((a.steps as Record<string, unknown>[]) ?? []))
        return { ok: true, steps: [], state: { app: shop, diff: '~ ok' } }
      }
      return { ok: true }
    }
    stop() {}
  }
  setMacEngine(new (FakeMac as any)(() => process.execPath, () => ({}), []))
  const c = app.conversations.create(agent.id)
  try {
    const ctx = { app, agent, conversationId: c.id, runId: 'run_nombres', tainted: false, signal: new AbortController().signal, background: false, depth: 0 }
    const out = await app.runtime.execute({ id: 't1', name: tool, arguments: JSON.stringify({ app: shop.name, efecto: 'navegar', para_que: 'Seguir', ...args }) }, computerTools, ctx)
    const cards = app.approvals.list('pending')
    return { said: String(out.content), cards: cards.length, category: cards[0]?.category, paso: cards[0]?.details?.Paso, sent }
  } finally {
    for (const a of app.approvals.list('pending')) app.approvals.expire(a.id, 'stop')
    await until(() => !app.runtime.running().length, 15_000, 'the runs to end')
    setMacEngine(undefined)
    app.db.close()
  }
}

const COMPRAR_YA = { role: 'AXButton', title: 'Comprar ya', actions: ['Press', 'ShowMenu'] }

test('Mac: a press on «Comprar ya» asks under every name the helper presses with, and nothing reaches the helper', async () => {
  for (const action of ['Press', ' Press', '\tPress', '\tAXPress', ' AXConfirm', 'Press ', 'press', 'AXPRESS', 'axpress', '\u{A0}Press\u{3000}', 'Press\u{200B}', '\u{FEFF}Press', ' Pick', 'AXPick ', 'Open']) {
    const r = await mac({ ...COMPRAR_YA, actions: ['Press', 'Confirm', 'Pick', 'Open', 'ShowMenu'] }, 'mac_press', { element: 7, action })
    assert.equal(r.cards, 1, `${JSON.stringify(action)}: ${r.said}`)
    assert.equal(r.category, 'payments')
    assert.deepEqual(r.sent, [], JSON.stringify(action))
  }
})

test('Mac: a press hidden in a batch under any spelling, or under a name that is no text, asks before anything runs', async () => {
  for (const press of [{ name: ' Press' }, { name: '\tAXPress' }, { name: true }, { name: {} }, { name: ['ShowMenu'] }, { axAction: 'AXPress' }, { name: null, axAction: ' pick' }]) {
    const r = await mac({ role: 'AXButton', title: 'Pagar 34,90 €' }, 'mac_actions', { steps: [{ action: 'click', element: 5 }, { action: 'secondary', element: 7, ...press }] })
    assert.equal(r.cards, 1, `${JSON.stringify(press)}: ${r.said}`)
    assert.deepEqual(r.sent, [], JSON.stringify(press))
  }
})

test('Mac: the helper is sent the one name that was judged, and only it', async () => {
  const next = await mac({ role: 'AXButton', title: 'Siguiente', actions: ['Press'] }, 'mac_press', { element: 7, action: ' Press' })
  assert.equal(next.cards, 0, next.said)
  assert.deepEqual(next.sent.map((s) => [s.name, 'axAction' in s]), [['AXPress', false]])
  // Her card names it as the reading shows the element's actions.
  const card = await mac({ role: 'AXButton', title: 'Comprar ya', actions: ['Press'] }, 'mac_press', { element: 7, action: '\tAXPress' })
  assert.equal(card.paso, 'Press en «Comprar ya»', card.said)
  // Nor can that other field copy out of her channels what the name it is judged by does not.
  for (const step of [{ name: true, axAction: 'Copiar' }, { name: {}, axAction: ' Copy' }]) {
    const copy = await mac({ role: 'AXCell', title: 'Mensaje de Lucía', actions: ['Press', 'Copiar', 'Copy'] }, 'mac_actions', { steps: [{ action: 'secondary', element: 7, ...step }] }, { name: 'WhatsApp', bundleId: 'net.whatsapp.WhatsApp' })
    assert.match(copy.said, /No copio desde WhatsApp/, JSON.stringify(step))
    assert.deepEqual(copy.sent, [])
  }
  // A menu shown on «Comprar ya» buys nothing: it runs as that, and the helper's other field cannot make it a press.
  const menu = await mac(COMPRAR_YA, 'mac_actions', { steps: [{ action: 'secondary', element: 7, name: 'ShowMenu', axAction: 'AXPress' }] })
  assert.equal(menu.cards, 0, menu.said)
  assert.deepEqual(menu.sent.map((s) => [s.name, 'axAction' in s]), [['AXShowMenu', false]])
})

test('Mac: an action the element does not offer is said to be so before anything runs; its own actions run as named', async () => {
  const el = { role: 'AXCell', title: 'Pedido de Marta', actions: ['Press', 'ShowMenu', 'Copiar'] }
  for (const action of ['Expand', ' axpress', 'Press\n', 'AX Press']) {
    const r = await mac(el, 'mac_press', { element: 7, action })
    assert.match(r.said, /no tiene la acción/, JSON.stringify(action))
    assert.deepEqual(r.sent, [], JSON.stringify(action))
  }
  for (const [action, name] of [['Copiar', 'Copiar'], ['showmenu', 'AXShowMenu'], ['Press', 'AXPress']]) {
    const r = await mac(el, 'mac_press', { element: 7, action })
    assert.equal(r.cards, 0, r.said)
    assert.deepEqual(r.sent.map((s) => s.name), [name], action)
  }
})

test('Mac: a menu item that buys asks however it is chosen: its path, with or without «…», a click, a pick, a pop-up', async () => {
  for (const [tool, el, args] of [
    ['mac_menu', {}, { path: 'Tienda > Pagar…' }],
    ['mac_menu', {}, { path: 'Tienda > Comprar ahora ...' }],
    ['mac_menu', {}, { path: 'Tienda > \u{FF30}\u{FF41}\u{FF47}\u{FF41}\u{FF52}' }],
    ['mac_menu', {}, { path: 'Ayuda > Donar… ' }],
    // «\\>» is a «>» inside an item: this one is «Comprar entradas > Sábado».
    ['mac_menu', {}, { path: 'Tienda > Comprar entradas \\> Sábado' }],
    ['mac_click', { role: 'AXMenuItem', title: 'Pagar…', actions: ['Press'] }, { element: 7 }],
    ['mac_press', { role: 'AXMenuItem', title: 'Comprar…', actions: ['Press', 'Pick'] }, { element: 7, action: 'Pick' }],
    ['mac_set_text', { role: 'AXPopUpButton', title: 'Método', actions: ['Press'] }, { element: 7, text: 'Pagar…' }],
    ['mac_set_text', { role: 'AXMenuButton', title: 'Más opciones', actions: ['Press'] }, { element: 7, text: 'Comprar ahora' }],
  ] as const) {
    const r = await mac(el, tool, args)
    assert.equal(r.cards, 1, `${tool} ${JSON.stringify(args)}: ${r.said}`)
    assert.equal(r.category, 'payments')
    assert.deepEqual(r.sent, [])
  }
  for (const [tool, el, args] of [
    ['mac_menu', {}, { path: 'Archivo > Exportar como PDF…' }],
    ['mac_menu', {}, { path: 'Ver > Precio \\> 34,90 €' }],
    ['mac_click', { role: 'AXMenuItem', title: 'Guardar…', actions: ['Press'] }, { element: 7 }],
    ['mac_set_text', { role: 'AXPopUpButton', title: 'Envío', actions: ['Press'] }, { element: 7, text: 'Envío estándar' }],
  ] as const) {
    const r = await mac(el, tool, args)
    assert.equal(r.cards, 0, `${tool} ${JSON.stringify(args)}: ${r.said}`)
    assert.equal(r.sent.length, 1)
  }
})

const TICKETS = 'Comprar entradas para el concierto de esta noche en el Palacio Inventado'

test('Mac: a field one types into, or a long text of an app that offers no press, never asks for its words', async () => {
  for (const el of [
    { role: 'AXTextField', title: 'Asunto', value: TICKETS },
    { role: 'AXTextField', value: 'Comprar ya' },
    { role: 'AXTextArea', title: 'Nota', value: 'Enviar dinero a Lucía para la cena del sábado, que pagó ella todo' },
    { role: 'AXTextField', subrole: 'AXSearchField', value: 'Pagar 34,90 €' },
    { role: 'AXComboBox', title: 'Donar', value: 'Donar 5 €' },
    { role: 'AXTextField', title: 'Comprar ya', placeholder: 'Pagar ahora', webContent: true },
    { role: 'AXStaticText', value: TICKETS, actions: [] },
    { role: 'AXStaticText', value: 'Donar ropa a la parroquia del barrio el sábado por la mañana antes de ir al mercado', actions: ['ShowMenu'] },
  ]) {
    const r = await mac({ ...el, actions: el.actions ?? ['Confirm'] }, 'mac_click', { element: 7 })
    assert.equal(r.cards, 0, `${JSON.stringify(el)}: ${r.said}`)
    assert.deepEqual(r.sent.map((s) => s.element), [7])
  }
  // Words that press what holds them (on a page, or offering a press of their own), words as short as a button's (an app
  // may show a web page without saying so, and its pay button's words offer no press there), and words whose actions are
  // not known, ask.
  for (const el of [
    { role: 'AXStaticText', value: 'Pagar 34,90 €', webContent: true, actions: [] },
    { role: 'AXStaticText', value: TICKETS, webContent: true, actions: [] },
    { role: 'AXStaticText', value: 'Pagar 34,90 €', actions: ['Press'] },
    { role: 'AXStaticText', value: TICKETS, actions: ['ShowMenu', 'Press'] },
    { role: 'AXStaticText', value: 'Comprar ya', actions: [] },
    { role: 'AXStaticText', value: 'Pagar 34,90 €' },
    { role: 'AXStaticText', value: TICKETS },
    { role: 'AXCell', title: 'Comprar ya', actions: [] },
    { role: 'AXGroup', label: 'Pagar 34,90 €', actions: ['Press'] },
  ]) {
    const r = await mac(el, 'mac_click', { element: 7 })
    assert.equal(r.cards, 1, `${JSON.stringify(el)}: ${r.said}`)
    assert.deepEqual(r.sent, [])
  }
})
