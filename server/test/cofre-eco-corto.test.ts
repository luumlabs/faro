import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserTools, snapshotText } from '../src/tools/browser.ts'
import { assertNotMasked, rememberMasked } from '../src/tools/masked-secrets.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * What a password manager's page hid from the model is not typed by the agent elsewhere, however short it is or
 * whatever it looks like: a CVV, a 3-digit PIN, a security answer that is a date, a password that is a word like
 * «segura», one made of signs alone. What the manager draws after a value (its strength badge, a date) is not hers.
 * Invented data (a test card, a test PIN).
 */

const PASS = 'https://pass.proton.me/u/0/share/x/item/y'
const SHOP = 'https://tienda.example/ayuda'
const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>
const refused = /una lectura te ocultó/

let n = 0
function world() {
  const page = { url: PASS }
  const ops: { op: string; p: any }[] = []
  const bridge = {
    async call(op: string, p: any) {
      ops.push({ op, p })
      if (op === 'describe' || op === 'focused') return { ref: p.ref, role: 'textbox', tag: 'input', type: 'text', label: 'Mensaje', submit: false, sensitive: false, url: page.url }
      if (op === 'snapshot') return { url: page.url, title: 'Página', text: '', elements: '' }
      return { url: page.url, title: 'Página' }
    },
  }
  const app: any = {
    bridge,
    policy: { autonomy: () => 'auto' },
    db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'auto' : d) },
    conversations: { messages: () => [] },
    activity: { add() {} },
    vault: { list: () => [], loginsFor: () => [], cards: () => [], activeAuthorization: () => undefined },
  }
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Faro' }, conversationId: `cnv_eco_corto_${++n}`, signal: new AbortController().signal, tainted: false }
  /** The manager's page is read with `text`, then the agent goes to the shop. */
  const read = (text: string) => {
    const reading = snapshotText({ url: PASS, title: 'Proton Pass', text, elements: '' } as any, false, ctx.conversationId)
    page.url = SHOP
    return reading
  }
  const type = async (text: string) => {
    const args = { ref: 'e1', text, efecto: 'escribir', para_que: 'Escribir en la ayuda' }
    const action = await web('browser_type').describe(args, ctx)
    return web('browser_type').run(args, { ...ctx, action })
  }
  return { ctx, read, type, typed: () => ops.filter((o) => o.op === 'type').map((o) => o.p.text) }
}

test('a 3-digit CVV hidden under its caption is not typed elsewhere, like a 4-digit PIN', async () => {
  const w = world()
  assert.doesNotMatch(w.read('Visa de prueba\nCVV\n737\nPIN\n4821'), /737|4821/)
  await assert.rejects(w.type('737'), refused)
  await assert.rejects(w.type('fueron 737 en total'), refused)
  await assert.rejects(w.type('4821'), refused)
  // Told only as itself: a longer number that holds those digits is typed.
  await w.type('pedido 77370')
  assert.deepEqual(w.typed(), ['pedido 77370'])
})

test('a security answer that is a date, or a password that is a word like «segura», right under its caption, is not typed elsewhere', async () => {
  const w = world()
  assert.doesNotMatch(w.read('Banco de prueba\nRespuesta de seguridad\n1965-03-12\nContraseña\nsegura'), /1965-03-12|segura/)
  await assert.rejects(w.type('1965-03-12'), refused)
  await assert.rejects(w.type('segura'), refused)
  assert.deepEqual(w.typed(), [])
})

test('what the manager draws after a value under the same caption (its strength badge, a date) stays typeable', async () => {
  const w = world()
  w.read('Correo de prueba\nContraseña\nOtraClave!2026x\nMuy fuerte\n2026-01-01')
  await assert.rejects(w.type('OtraClave!2026x'), refused)
  await w.type('Muy fuerte')
  await w.type('2026-01-01')
  assert.deepEqual(w.typed(), ['Muy fuerte', '2026-01-01'])
})

test('a hidden value of 1 to 3 characters, or of signs alone, is remembered: told only as itself', () => {
  const ctx: any = { app: { vault: { list: () => [] }, conversations: { messages: () => [] }, db: { setting: (_k: string, d: unknown) => d } }, agent: { id: 'agt_1' }, conversationId: 'cnv_eco_corto_directo' }
  rememberMasked(ctx.conversationId, '913')
  rememberMasked(ctx.conversationId, '%&/()=?¿')
  assert.throws(() => assertNotMasked(ctx, '913', 'browser'), refused)
  assert.throws(() => assertNotMasked(ctx, 'clave %&/()=?¿', 'browser'), refused)
  assert.doesNotThrow(() => assertNotMasked(ctx, 'en el 9130', 'browser'))
})
