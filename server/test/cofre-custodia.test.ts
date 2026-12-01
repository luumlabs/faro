import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import { setLanguage } from '../src/i18n/index.ts'

/*
 * Custodia de credenciales (docs/arquitectura/01-roadmap.md F1): una contraseña guardada deja de ofrecerse sola
 * cuando caduca o cuando un agente ya no tiene permiso, y las de Proton Pass se guardan como referencia sin copiar
 * el valor. Un elemento caducado se comporta como revocado, no como un error genérico.
 */

setLanguage('es')

function vault() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-custodia-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  for (const a of ['agt_1', 'agt_2']) {
    db.insert('agents', { id: a, name: a, glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  }
  const store = new Map<string, string>()
  const secrets: any = {
    set: async (k: string, v: string) => void store.set(k, v),
    get: async (k: string) => store.get(k) ?? null,
    delete: async (k: string) => void store.delete(k),
  }
  return { v: new Vault(db, secrets), store, db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

/*
 * Nothing sets an expiry or takes one agent off an item any more, but the Cofre still honours the items that were
 * stored with either: these write that stored state the way it is kept.
 */
const expire = (db: Db, itemId: string, at: number | null) => void db.run('UPDATE vault_items SET expires_at = ? WHERE id = ?', at === null ? null : new Date(at).toISOString(), itemId)
const revoke = (db: Db, itemId: string, agentId: string) => void db.run('DELETE FROM vault_grants WHERE item_id = ? AND agent_id = ?', itemId, agentId)

test('una contraseña caducada deja de ofrecerse, y vuelve si se le quita la fecha', async () => {
  const { v, db, cleanup } = vault()
  try {
    const item = await v.addLogin({ domain: 'bank.example', username: 'ana', password: 'secreto', agents: ['agt_1'] })
    assert.deepEqual(v.loginsFor('bank.example', 'agt_1').map((i) => i.id), [item.id])

    const past = Date.now() - 60_000
    expire(db, item.id, past)
    assert.equal(v.get(item.id).expiresAt, new Date(past).toISOString())
    assert.deepEqual(v.loginsFor('bank.example', 'agt_1'), [])

    expire(db, item.id, null)
    assert.deepEqual(v.loginsFor('bank.example', 'agt_1').map((i) => i.id), [item.id])
  } finally {
    cleanup()
  }
})

for (const change of ['revoke', 'expire', 'remove', 'sites'] as const) {
  test(`una lectura pendiente de Proton Pass no entrega el secreto tras ${change}`, async () => {
    const { v, db, cleanup } = vault()
    try {
      const item = await v.addPassLogin({ domain: 'bank.example', username: 'ana', shareId: 'test-share', itemId: 'test-item', agents: ['agt_1'] })
      let started!: () => void
      let finish!: (value: string) => void
      const reading = new Promise<void>((resolve) => { started = resolve })
      v.passReader = async () => { started(); return new Promise<string>((resolve) => { finish = resolve }) }
      const pending = v.secret(item.id, 'Entrar en bank.example', 'agt_1')
      await reading
      if (change === 'revoke') v.forgetAgent('agt_1')
      if (change === 'expire') expire(db, item.id, Date.now() - 1000)
      if (change === 'remove') await v.remove(item.id)
      if (change === 'sites') v.setMetadata(item.id, { sites: 'other.example' })
      finish('FAKE-secret-never-release')
      await assert.rejects(pending)
      assert.equal(v.uses(item.id).length, 1)
      assert.notEqual(v.uses(item.id)[0]!.result, 'ok')
      assert.doesNotMatch(JSON.stringify(v.uses(item.id)), /FAKE-secret/)
    } finally { cleanup() }
  })
}

test('un fallo de Proton Pass o JSON no se registra como éxito ni revela salida secreta', async () => {
  const { v, store, cleanup } = vault()
  try {
    const item = await v.addPassLogin({ domain: 'bank.example', username: 'ana', shareId: 'test-share', itemId: 'test-item', agents: ['agt_1'] })
    v.passReader = async () => { throw new Error('FAKE-secret-in-provider-error') }
    await assert.rejects(v.secret(item.id, 'Entrar', 'agt_1'), (e: Error) => !e.message.includes('FAKE-secret'))
    store.set(`vault:${item.id}`, 'FAKE-secret-invalid-json')
    await assert.rejects(v.secret(item.id, 'Entrar', 'agt_1'), (e: Error) => !e.message.includes('FAKE-secret'))
    assert.deepEqual(v.uses(item.id).map((use) => use.result), ['failed', 'failed'])
  } finally { cleanup() }
})

test('sin bitácora no se entrega el secreto', async () => {
  const { v, db, cleanup } = vault()
  try {
    const item = await v.addLogin({ domain: 'bank.example', username: 'ana', password: 'FAKE-secret', agents: ['agt_1'] })
    db.run('DROP TABLE vault_use')
    await assert.rejects(v.secret(item.id, 'Entrar', 'agt_1'), /no se ha entregado/)
  } finally { cleanup() }
})

test('un agente sin permiso deja de recibir la contraseña; los demás la conservan', async () => {
  const { v, db, cleanup } = vault()
  try {
    const item = await v.addLogin({ domain: 'mail.example', username: 'ana', password: 'x', agents: ['agt_1', 'agt_2'] })
    revoke(db, item.id, 'agt_1')
    assert.deepEqual(v.get(item.id).agents, ['agt_2'])
    assert.deepEqual(v.loginsFor('mail.example', 'agt_1'), [])
    assert.deepEqual(v.loginsFor('mail.example', 'agt_2').map((i) => i.id), [item.id])

    v.forgetAgent('agt_2')
    assert.deepEqual(v.get(item.id).agents, [])
    assert.deepEqual(v.loginsFor('mail.example', 'agt_2'), [])
  } finally {
    cleanup()
  }
})

test('caducada también se bloquea al leer el secreto, no solo en el listado', async () => {
  const { v, db, cleanup } = vault()
  try {
    const item = await v.addLogin({ domain: 'bank.example', username: 'ana', password: 'secreto', agents: ['agt_1'] })
    expire(db, item.id, Date.now() - 1_000)
    await assert.rejects(v.secret(item.id, 'x', 'agt_1'), /caduc/i)
    expire(db, item.id, null)
    assert.deepEqual(await v.secret(item.id, 'x', 'agt_1'), { password: 'secreto' })
  } finally {
    cleanup()
  }
})

test('una tarjeta caducada deja de ofrecerse para pagar', async () => {
  const { v, db, cleanup } = vault()
  try {
    const card = await v.addCard({ number: '4242424242424242', expMonth: '12', expYear: '2030', cvc: '123', name: 'ANA', agents: ['agt_1'] })
    assert.deepEqual(v.cards('agt_1').map((i) => i.id), [card.id])
    expire(db, card.id, Date.now() - 1_000)
    assert.deepEqual(v.cards('agt_1'), [])
  } finally {
    cleanup()
  }
})

test('cada lectura de un secreto deja rastro de quién y por qué, sin valor', async () => {
  const { v, cleanup } = vault()
  try {
    const item = await v.addLogin({ domain: 'mail.example', username: 'ana', password: 'secreto', agents: ['agt_1'] })
    await v.secret(item.id, 'Entrar en mail.example', 'agt_1')
    const uses = v.uses(item.id)
    assert.equal(uses.length, 1)
    assert.equal(uses[0]!.agentId, 'agt_1')
    assert.equal(uses[0]!.reason, 'Entrar en mail.example')
    assert.ok(!JSON.stringify(uses).includes('secreto'))
  } finally {
    cleanup()
  }
})

test('cuentas ambiguas o desconocidas no se leen; la seleccionada queda ligada a la autorización', async () => {
  const { v, db, cleanup } = vault()
  try {
    const { browserTools } = await import('../src/tools/browser.ts')
    const tool = browserTools.find((t) => t.name === 'browser_fill_login') as any
    const first = await v.addLogin({ label: 'Mail', domain: 'mail.example', username: 'personal', password: 'private-one', agents: ['agt_1'] })
    const second = await v.addLogin({ label: 'Mail', domain: 'mail.example', username: 'work', password: 'private-two', agents: ['agt_1'] })
    const filled: string[] = []
    const ctx: any = { agent: { id: 'agt_1' }, conversationId: 'cnv_select', app: { vault: v, activity: { add() {} }, bridge: { call: async (op: string, args: any) => {
      if (op === 'fill') { filled.push(args.value); return {} }
      if (op === 'describe') return { ref: 'e1', tag: 'input', type: 'password', role: 'input', sensitive: true }
      return { url: 'https://mail.example' }
    } } } }
    for (const account of [undefined, 'Mail', 'Typo']) {
      await assert.rejects(tool.describe({ password_ref: 'e1', account }, ctx), /varias credenciales|no coincide/)
      await assert.rejects(tool.run({ password_ref: 'e1', account }, ctx), /varias credenciales|no coincide/)
    }
    assert.equal(v.uses().length, 0)
    ctx.action = await tool.describe({ password_ref: 'e1', account: second.id }, ctx)
    assert.equal(ctx.action.vaultItem, second.id)
    await tool.run({ password_ref: 'e1', account: second.id }, ctx)
    assert.deepEqual(filled, ['private-two'])
    revoke(db, second.id, 'agt_1')
    await v.addLogin({ label: second.id, domain: 'mail.example', username: 'impersonated-label', password: 'never-fill', agents: ['agt_1'] })
    // Even without a selector on the run, the described account cannot become another account.
    await assert.rejects(tool.run({ password_ref: 'e1' }, ctx), /autorizada ya no está disponible/)
    assert.deepEqual(filled, ['private-two'])
    assert.equal(v.canUse(first.id, 'agt_1'), true)
  } finally { cleanup() }
})

test('una cuenta caducada de otro host del mismo servicio conserva la explicación de dominio exacto; la de un sitio cualquiera no se ofrece para un subdominio', async () => {
  const { v, db, cleanup } = vault()
  try {
    const { browserTools } = await import('../src/tools/browser.ts')
    const tool = browserTools.find((t) => t.name === 'browser_fill_login') as any
    const ctxOn = (url: string): any => ({ agent: { id: 'agt_1' }, conversationId: 'cnv_parent', app: { vault: v, bridge: { call: async () => ({ url }) } } })
    const google = await v.addLogin({ domain: 'google.com', username: 'ana', password: 'secret', agents: ['agt_1'] })
    expire(db, google.id, Date.now() - 1000)
    await assert.rejects(tool.describe({ password_ref: 'e1' }, ctxOn('https://ads.google.com')), (error: Error) => /caducó/.test(error.message) && /sitio exacto/.test(error.message) && /ads\.google\.com/.test(error.message))
    // A subdomain of a site Faro knows nothing of may be someone else's (another tenant of a provider): no hint to add it.
    const item = await v.addLogin({ domain: 'parent.example', username: 'ana', password: 'secret', agents: ['agt_1'] })
    expire(db, item.id, Date.now() - 1000)
    await assert.rejects(tool.describe({ password_ref: 'e1' }, ctxOn('https://login.parent.example')), (error: Error) => !/sitio exacto|escribe login\.parent\.example/.test(error.message))
  } finally { cleanup() }
})

test('tarjetas con igual etiqueta no se sustituyen al pedir o ejecutar una autorización', async () => {
  const { v, db, cleanup } = vault()
  try {
    const { browserTools } = await import('../src/tools/browser.ts')
    const tool = browserTools.find((t) => t.name === 'payment_authorize') as any
    const args = { merchant: 'Test shop', amount: 10, currency: 'USD', description: 'Test only' }
    const card = { label: 'Visa', number: '4242424242424242', expMonth: '12', expYear: '2030', cvc: '123', name: 'TEST', agents: ['agt_1'] }
    await v.addCard(card)
    const second = await v.addCard(card)
    const ctx: any = { agent: { id: 'agt_1' }, conversationId: 'cnv_card', app: { vault: v, bridge: { call: async () => ({ url: 'https://shop.example' }) } } }
    await assert.rejects(tool.describe({ ...args, card: 'Visa' }, ctx), /varias credenciales/)
    await assert.rejects(tool.describe({ ...args, card: 'Typo' }, ctx), /no coincide/)
    ctx.action = await tool.describe({ ...args, card: second.id }, ctx)
    assert.equal(ctx.action.vaultItem, second.id)
    const { substance } = await import('../src/agents/step-guards.ts')
    assert.notEqual(substance(ctx.action), substance({ ...ctx.action, vaultItem: 'another-card' }), 'una aprobación conservada no cubre otra tarjeta con igual nombre')
    revoke(db, second.id, 'agt_1')
    await v.addCard({ ...card, label: second.id })
    await assert.rejects(tool.run(args, ctx), /autorizada ya no está disponible/)
    assert.equal(v.ledger().length, 0)
  } finally { cleanup() }
})

test('los avisos de custodia dicen que no se la deja usar o que caducó, y nunca contradicen al Cofre', async () => {
  const { v, db, cleanup } = vault()
  try {
    const { custodyNote, cardNote } = await import('../src/tools/cofre-notes.ts')
    const { siteCovers, siteNear } = await import('../src/services/sites.ts')
    const ctx: any = { agent: { id: 'agt_1' }, app: { vault: v } }
    const match = (domain: string) => (d: string) => siteCovers(d, domain) || siteNear(d, domain)

    // Nunca fue de agt_1: no se dice «revocada», que no se sabe, sino lo que hay.
    const revoked = await v.addLogin({ domain: 'padre.example', username: 'ana', password: 'x', agents: ['agt_2'] })
    assert.match(custodyNote(ctx, match('login.padre.example')), /no te la deja usar/i)
    assert.doesNotMatch(custodyNote(ctx, match('login.padre.example')), /revocada/i)
    assert.match(custodyNote(ctx, match('login.padre.example')), /padre\.example/, 'nombra el sitio guardado')

    // Caducada del mismo dominio: manda la caducidad, no la revocación.
    const stale = await v.addLogin({ domain: 'shop.example', username: 'ana', password: 'x', agents: ['agt_1'] })
    expire(db, stale.id, Date.now() - 60_000)
    const note = custodyNote(ctx, match('shop.example'))
    assert.match(note, /caducó/i)
    assert.match(note, new RegExp(stale.id === revoked.id ? 'x' : 'shop\\.example|«'))
    assert.ok(note.startsWith(' '), 'viene espaciada para concatenar')

    // Una tarjeta caducada se explica.
    const card = await v.addCard({ number: '4242424242424242', expMonth: '12', expYear: '2030', cvc: '123', name: 'ANA', agents: ['agt_1'] })
    expire(db, card.id, Date.now() - 60_000)
    assert.match(cardNote(ctx), /caducó/i)

    // Sin nada que decir, cadena vacía (no inventa nota).
    assert.equal(custodyNote(ctx, match('nada.example')), '')
  } finally {
    cleanup()
  }
})

test('el mensaje de browser_fill_login trae una sola nota de custodia, también en inglés', async () => {
  const { v, cleanup } = vault()
  try {
    const { browserTools } = await import('../src/tools/browser.ts')
    const { siteCovers, siteNear } = await import('../src/services/sites.ts')
    const tool = browserTools.find((t) => t.name === 'browser_fill_login') as any
    const revoked = await v.addLogin({ domain: 'bank.example', username: 'ana', password: 'x', agents: ['agt_2'] })
    const call = () =>
      tool.describe(
        { password_ref: 'e1' },
        {
          agent: { id: 'agt_1' },
          conversationId: 'cnv_1',
          action: undefined,
          app: {
            vault: v,
            bridge: {
              call: async (op: string) =>
                op === 'describe'
                  ? { tag: 'input', type: 'password', role: 'input', label: 'password', ref: 'e1', url: 'https://bank.example/', frameUrl: 'https://bank.example/', sensitive: true }
                  : { url: 'https://bank.example/', title: 'Banco' },
            },
          },
        },
      )
    // Sin `currentUrl` real se usa el `describe` del puente: el dominio sale de ahí.
    for (const lang of ['es', 'en'] as const) {
      setLanguage(lang)
      const message = await call().then(() => '', (e: any) => String(e.message))
      assert.match(message, /Sin credencial|No credential/i, lang)
      assert.doesNotMatch(message, /En el Cofre tienes|The Vault has for/i, lang)
      assert.doesNotMatch(message, /guardó una cuenta para|saved an account for/i, lang)
      if (lang === 'en') assert.doesNotMatch(message, /Quién puede usarla/)
    }
    setLanguage('es')
    assert.equal(revoked.kind, 'login')
  } finally {
    cleanup()
  }
})
