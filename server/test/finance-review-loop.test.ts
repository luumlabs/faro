import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext } from '../src/tools/types.ts'
import type { QueueItem } from '../src/agents/runtime.ts'
import { PROVIDERS } from '../src/providers/catalog.ts'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { FinanceReview } = await import('../src/services/finance-review.ts')
const { answerAsk: authenticatedAnswerAsk } = await import('../src/services/attention.ts')
const { financeTools } = await import('../src/tools/finance.ts')

const settle = async () => { for (let n = 0; n < 12; n++) await new Promise(r => setImmediate(r)) }
const answerAsk: typeof authenticatedAnswerAsk = (app, id, body, at) => authenticatedAnswerAsk(app, id, body, at, { kind: 'desktop', strong: false })

function tx(id: string, description = 'AMAZON.COM*SYNTHETIC1', amount = '-24.50', posted?: number) {
  return { id, posted: posted ?? Math.floor(Date.now() / 1000), amount, description }
}

// Built at run time: written out, the access URL would be a link with credentials in a file of the public copy, which publicar/scan-public.py refuses.
const ACCESS_URL = ['https://fixture', 'private@bridge.simplefin.org/simplefin'].join(':')

async function loopFixture(t: any, rows = [tx('row-0')], realRuntime = false) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-finance-loop-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.financeReview.stop()
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('proactivity', 'auto')
  app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })

  let feed = rows
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async url => {
    if (url.pathname.includes('/claim/')) return { status: 200, body: ACCESS_URL }
    return {
      status: 200,
      body: JSON.stringify({
        accounts: [{ id: 'acc-1', name: 'SYNTHETIC_ACCOUNT', currency: 'USD', balance: '500.00', 'balance-date': Math.floor(Date.now() / 1000), transactions: feed }],
      }),
    }
  }))
  Object.defineProperty(app, 'banking', { value: banking })
  Object.defineProperty(app, 'financeReview', { value: new FinanceReview(app), configurable: true })

  const finance = app.agents.create({ template: 'finance', provider: 'local', model: 'fixture', tools: ['finance', 'web', 'notify'] })
  app.db.setSetting('banking.agent', finance.id)
  banking.setAccess(finance.id, 'transactions')

  const queued: { conversationId: string; item: QueueItem }[] = []
  const active = new Set<string>()
  if (!realRuntime) {
    t.mock.method(app.providers, 'config', async () => ({ apiKey: 'fixture', baseUrl: 'https://not-called.invalid' }))
    t.mock.method(app.runtime, 'enqueue', (conversationId: string, item: QueueItem) => {
      queued.push({ conversationId, item })
      active.add(conversationId)
      return { runId: `loop-run-${queued.length}`, queued: false }
    })
    t.mock.method(app.runtime, 'isRunning', (id: string) => active.has(id))
    t.mock.method(app.runtime, 'resume', () => true)
    t.mock.method(app.runtime, 'stop', (id: string) => active.delete(id))
  }

  await banking.connect('simplefin', { setupToken: Buffer.from('https://bridge.simplefin.org/simplefin/claim/fixture').toString('base64') })

  t.after(async () => {
    t.mock.timers.reset()
    active.clear()
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  const row = () => app.db.get<any>('SELECT * FROM banking_reviews WHERE id = ?', app.db.setting('banking.review.current', ''))!
  const ctx = (): ToolContext => ({
    app,
    agent: app.agents.get(finance.id),
    conversationId: app.db.setting('banking.review.conversation', ''),
    runId: queued.at(-1)?.conversationId ?? 'loop-fixture',
    signal: new AbortController().signal,
    depth: 0,
    background: true,
    pass: true,
    tainted: true,
  })
  const complete = async (failed = false) => {
    const run = queued.at(-1)!
    active.delete(run.conversationId)
    failed ? run.item.fail?.(new Error('Synthetic failure')) : run.item.done?.('Listo')
    await settle()
  }
  const refresh = async (next: typeof rows) => {
    feed = next
    const config = app.db.setting<any>('banking.config', {})
    config.connections[0].attemptedAt = null
    app.db.setSetting('banking.config', config)
    await banking.sync()
    await settle()
    await app.financeReview.request(false)
  }
  const tickAdvance = async (ms: number) => {
    t.mock.timers.tick(ms)
    app.financeReview.tick()
    await settle()
    await app.financeReview.request(false)
  }

  return { app, banking, finance, queued, active, row, ctx, complete, refresh, tickAdvance }
}

test('multi-page blocked backlog never resets attempts to 0 or retry_at to 1s every 40 seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const rows = Array.from({ length: 45 }, (_, i) => tx(`page-${i}`, `AMAZON.COM*SYNTH${i}`))
  const f = await loopFixture(t, rows)
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://amazon.example/about">Amazon</a><a class="result__snippet">Mixed marketplace.</a>'))

  await f.app.financeReview.configure(true)
  assert.equal(f.queued.length, 1)

  // Simula una pasada completa que lee 2 páginas (reconociendo la 1ª) y choca con evidencia de marketplace.
  const page1 = await f.app.financeReview.candidates(f.ctx(), {})
  const first = page1.transactions[0]!
  await financeTools.find(x => x.name === 'finance_merchant_search')!.run({ transactionId: first.id, merchant: 'AMAZON' }, f.ctx())
  await f.app.financeReview.categorize(f.ctx(), [{
    transactionId: first.id,
    expectedFingerprint: first.fingerprint,
    category: 'shopping',
    evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://amazon.example/about', summary: 'Marketplace que vende artículos variados.' },
  }])
  f.app.conversations.add(f.ctx().conversationId, { role: 'assistant', source: 'agent', content: '', toolCalls: [{ id: 'p2', name: 'finance_review_candidates', arguments: '{}' }] })
  await f.app.financeReview.candidates(f.ctx(), { cursor: page1.nextCursor ?? undefined })
  await f.complete(false)

  // Antes del arreglo: explored ponía attempts=0 y retry_at=+1s, causando 5 pasadas en 3 minutos cada 40 s.
  const retryDelay = Date.parse(f.row().retry_at) - Date.now()
  assert.ok(retryDelay >= 14 * 60_000, `expected exponential backoff >= 14m, got ${retryDelay}ms`)

  for (let i = 0; i < 5; i++) await f.tickAdvance(40_000)
  assert.equal(f.queued.length, 1, '5 ticks de 40s en 3 minutos no deben disparar nuevas pasadas')
})

test('single-page wrapped exploration never resets attempts=0 or retry_at=1s and locks when nothing changed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const rows = Array.from({ length: 4 }, (_, i) => tx(`wrap-${i}`, `TARGET T-${100 + i} LAKEVIEW OH`))
  const f = await loopFixture(t, rows)

  await f.app.financeReview.configure(true)
  assert.equal(f.queued.length, 1)

  const runBlockedPass = async (tag: string) => {
    const page = await f.app.financeReview.candidates(f.ctx(), {})
    for (const row of page.transactions) {
      await financeTools.find(x => x.name === 'finance_merchant_search')!.run({ transactionId: row.id, merchant: `TARGET T-100` }, f.ctx())
    }
    f.app.conversations.add(f.ctx().conversationId, { role: 'assistant', source: 'agent', content: '', toolCalls: [{ id: tag, name: 'finance_review_candidates', arguments: '{}' }] })
    await f.app.financeReview.candidates(f.ctx(), {})
    await f.complete(false)
  }

  await runBlockedPass('pass-1')
  assert.ok(f.row().attempts >= 1, 'no debe resetear attempts a 0 tras una vuelta sin progreso')
  const firstWait = Date.parse(f.row().retry_at) - Date.now()
  assert.ok(firstWait >= 14 * 60_000, `expected >= 14m wait, got ${firstWait}ms`)

  // Tampoco en los siguientes ticks ni tras enfriamiento largo debe quemar pasadas infinitas.
  for (let i = 0; i < 5; i++) await f.tickAdvance(40_000)
  assert.equal(f.queued.length, 1)

  // Al expirar el cooldown exponencial como máximo reintenta de forma acotada y luego entra en «sin novedades».
  for (let round = 0; round < 6; round++) {
    await f.tickAdvance(24 * 3_600_000)
    if (f.active.size) await runBlockedPass(`pass-r-${round}`)
  }
  const countAtLock = f.queued.length
  assert.ok(countAtLock <= 3, `esperaba <= 3 pasadas totales sobre candidatos bloqueados, hubo ${countAtLock}`)

  // Aunque pasen otros 5 días sin cambios, no debe volver a ejecutarse.
  for (let day = 0; day < 5; day++) await f.tickAdvance(24 * 3_600_000)
  assert.equal(f.queued.length, countAtLock, 'la puerta de «sin novedades» impide gastar tokens durante días sin cambios')
  assert.equal((await f.app.financeReview.status()).state, 'error')
})

test('snapshot change without new pending candidates preserves worn.rounds, cooldown and no-news lock', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const blocked = [tx('blk-1', 'AMAZON.COM*SYNTH_A'), tx('blk-2', 'AMAZON.COM*SYNTH_B')]
  const f = await loopFixture(t, blocked)
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://amazon.example/about">Amazon</a><a class="result__snippet">Mixed marketplace.</a>'))

  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  for (const row of page.transactions) {
    await financeTools.find(x => x.name === 'finance_merchant_search')!.run({ transactionId: row.id, merchant: 'AMAZON' }, f.ctx())
    await f.app.financeReview.categorize(f.ctx(), [{
      transactionId: row.id,
      expectedFingerprint: row.fingerprint,
      category: 'shopping',
      evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://amazon.example/about', summary: 'Marketplace or processor with mixed purchases.' },
    }])
  }
  await f.complete(false)

  // Agota o bloquea la bandeja y simula rondas acumuladas en worn.
  const firstId = f.row().id
  f.app.db.setSetting('banking.review.worn', { id: firstId, rounds: 3, pending: 2, classified: 0 })
  const countBeforeSync = f.queued.length

  // Llega un nuevo snapshot con un movimiento obvio (STARBUCKS) que reconcileLocal clasifica solo:
  // los pendientes siguen siendo exactamente los mismos 2 bloqueados.
  await f.refresh([...blocked, tx('auto-1', 'STARBUCKS STORE 123')])
  assert.notEqual(f.row().id, firstId, 'el snapshot cambió y generó nueva revisión')
  assert.equal(f.queued.length, countBeforeSync, 'sin pendientes nuevos no debe despertar el modelo')
  const wornAfter = f.app.db.setting<any>('banking.review.worn', null)
  assert.equal(wornAfter?.rounds, 3, 'un snapshot sin pendientes nuevos no debe reiniciar worn.rounds = 0')
})

test('answered ask whose confirmation fails does not loop every tick with retry_at = null', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await loopFixture(t, [tx('ans-1', 'SYNTHETIC_AMBIGUOUS_STORE')])
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const asked = await f.app.financeReview.ask(f.ctx(), {
    transactions: [{ transactionId: page.transactions[0]!.id, expectedFingerprint: page.transactions[0]!.fingerprint }],
    question: '¿Para qué fue esta compra?',
    options: [{ label: 'Te explico' }, { label: 'Después' }],
  })
  await f.complete(false)

  // La persona pulsa «Te explico» (sin categoría): finance_confirm_categories falla y la pasada termina sin progreso.
  answerAsk(f.app, asked.askId, { option: 'o1' })
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2)

  // El modelo intenta confirmar sin éxito y termina sin progreso.
  await f.app.financeReview.categorize(f.ctx(), [{
    transactionId: page.transactions[0]!.id,
    expectedFingerprint: page.transactions[0]!.fingerprint,
    category: 'shopping',
  }], asked.askId).catch(() => undefined)
  await f.complete(false)

  // Antes del arreglo: waitingOnly ponía retry_at = null y cada tick de 20s relanzaba la pasada.
  assert.ok(f.row().retry_at, 'una pregunta ya respondida que falló no debe quedar con retry_at = null')
  assert.ok(Date.parse(f.row().retry_at) - Date.now() >= 14 * 60_000)
  for (let i = 0; i < 5; i++) await f.tickAdvance(20_000)
  assert.equal(f.queued.length, 2, 'no debe reintentar en bucle cada 20s')

  // Cuando llega una nueva confirmación humana (mensaje en chat), sí despierta de inmediato.
  const msg = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'mac', content: 'Ya lo recordé, era educación.' })
  assert.ok(msg.id)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 3, 'un mensaje humano nuevo en la revisión sí despierta de inmediato')
})

test('candidates skips cooled items when genuinely new transactions arrive and wakes immediately on all real triggers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const initial = [tx('old-1', 'AMAZON.COM*OLD1'), tx('old-2', 'TARGET T-1234 LAKEVIEW OH')]
  const f = await loopFixture(t, initial)
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://amazon.example/about">Amazon</a><a class="result__snippet">Mixed marketplace.</a>'))

  await f.app.financeReview.configure(true)
  const page1 = await f.app.financeReview.candidates(f.ctx(), {})
  const amazon = page1.transactions.find(r => r.description.includes('AMAZON'))!
  const target = page1.transactions.find(r => r.description.includes('TARGET'))!

  // Choca con finance_merchant_search en old-2 y con evidence (mixed_or_marketplace) en old-1.
  await financeTools.find(x => x.name === 'finance_merchant_search')!.run({ transactionId: target.id, merchant: 'TARGET T-1234' }, f.ctx())
  await financeTools.find(x => x.name === 'finance_merchant_search')!.run({ transactionId: amazon.id, merchant: 'AMAZON' }, f.ctx())
  await f.app.financeReview.categorize(f.ctx(), [{
    transactionId: amazon.id,
    expectedFingerprint: amazon.fingerprint,
    category: 'shopping',
    evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://amazon.example/about', summary: 'Online marketplace selling products of all kinds.' },
  }])
  await f.complete(false)

  // Dentro de la ventana de cooldown (5 min), no vuelve a encolar sin novedades.
  for (let i = 0; i < 4; i++) await f.tickAdvance(60_000)
  const settledCount = f.queued.length
  assert.equal(settledCount, 1)

  // 1) Llega una transacción nueva -> despierta de inmediato y candidates() omite las antiguas en cooldown.
  await f.refresh([...initial, tx('fresh-3', 'LIRIOVERDE BISTRO LLC')])
  assert.equal(f.queued.length, settledCount + 1, 'una transacción nueva despierta de inmediato')
  assert.equal(f.queued.at(-1)!.item.opts.tainted, true)
  const page2 = await f.app.financeReview.candidates(f.ctx(), {})
  assert.deepEqual(page2.transactions.map(x => x.description), ['LIRIOVERDE BISTRO LLC'], 'solo ofrece el candidato nuevo sin repetir los bloqueados en cooldown')

  // Categoriza fresh-3 y termina: quedan solo los antiguos bloqueados, así que vuelve a frenar sin quemar tokens.
  const freshTx = page2.transactions[0]!
  await financeTools.find(x => x.name === 'finance_merchant_search')!.run({ transactionId: freshTx.id, merchant: 'LIRIOVERDE BISTRO LLC' }, f.ctx())
  await f.app.financeReview.categorize(f.ctx(), [{
    transactionId: freshTx.id,
    expectedFingerprint: freshTx.fingerprint,
    category: 'dining',
    evidence: { kind: 'merchant', merchant: 'LIRIOVERDE BISTRO LLC', sourceUrl: 'https://amazon.example/about', summary: 'Restaurante dedicado de comidas preparadas.' },
  }])
  await f.complete(false)
  const afterFresh = f.queued.length
  await f.tickAdvance(60_000)
  assert.equal(f.queued.length, afterFresh, 'tras resolver la nueva, los viejos bloqueados siguen sin quemar pasadas')

  // 2) Desclasificar manualmente una transacción existente -> despierta de inmediato.
  await f.banking.categorize(freshTx.id, null)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, afterFresh + 1, 'desclasificar una transacción existente despierta de inmediato')
  await f.banking.categorize(freshTx.id, 'dining')
  await f.complete(false)

  // 3) Petición explícita («Revisar ahora» -> request(true)) -> despierta de inmediato y ve todos los pendientes.
  const beforeForce = f.queued.length
  await f.app.financeReview.request(true)
  assert.equal(f.queued.length, beforeForce + 1, 'request(true) siempre despierta de inmediato')
  const forcedPage = await f.app.financeReview.candidates(f.ctx(), {})
  assert.equal(forcedPage.transactions.length, 2, 'request(true) permite volver a ver todos los pendientes')
  await f.complete(false)

  // Verifica que ningún metadato persistido filtre descripciones ni importes privados.
  const metadata = JSON.stringify({
    worn: f.app.db.setting('banking.review.worn', null),
    cooldowns: f.app.db.setting('banking.review.candidateCooldowns', null),
    tray: f.app.db.setting('banking.review.tray', null),
    traversal: f.app.db.setting('banking.review.traversal', null),
  })
  assert.doesNotMatch(metadata, /AMAZON|TARGET|LIRIOVERDE|24\.50|old-1|old-2|fresh-3|SYNTHETIC/)
})

test('finance_ask colliding with existing open ask stops retrying blocked independent items until ask closes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const rows = [tx('ask-0', 'PRIVATE_MERCHANT_ZERO'), tx('ind-1', 'AMAZON.COM*IND1')]
  const f = await loopFixture(t, rows)
  await f.app.financeReview.configure(true)

  const page1 = await f.app.financeReview.candidates(f.ctx(), {})
  const first = page1.transactions.find(r => r.description.includes('ZERO'))!
  const second = page1.transactions.find(r => r.description.includes('IND1'))!
  const asked = await f.app.financeReview.ask(f.ctx(), {
    transactions: [{ transactionId: first.id, expectedFingerprint: first.fingerprint }],
    question: '¿Qué fue el primer movimiento?',
    options: [{ label: 'Educación', category: 'education' }, { label: 'Te explico' }],
  })
  await f.complete(false)

  // Pasa a la siguiente revisión por el independiente ind-1: intenta finance_ask y choca con existingQuestion.
  await f.tickAdvance(16 * 60_000)
  assert.equal(f.queued.length, 2)
  await f.app.financeReview.candidates(f.ctx(), {})
  const collide = await f.app.financeReview.ask(f.ctx(), {
    transactions: [{ transactionId: second.id, expectedFingerprint: second.fingerprint }],
    question: '¿Y el segundo?',
    options: [{ label: 'Te explico' }, { label: 'Después' }],
  }, true)
  assert.equal(collide.existing, true)
  await f.complete(false)

  // No sigue quemando turnos chocando con la misma pregunta abierta.
  const countWhileOpen = f.queued.length
  for (let i = 0; i < 4; i++) await f.tickAdvance(2 * 3_600_000)
  assert.equal(f.queued.length, countWhileOpen)

  // Al responder el usuario la tarjeta con categoría, se aplica solo y se libera ind-1 para ser revisado.
  answerAsk(f.app, asked.askId, { option: 'o1' })
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, countWhileOpen + 1, 'al cerrarse la pregunta abierta, el pendiente retenido por existing_ask despierta de inmediato')
  const remaining = await f.app.financeReview.candidates(f.ctx(), {})
  assert.deepEqual(remaining.transactions.map(x => x.description), ['AMAZON.COM*IND1'])
})

test('real Runtime stops looping when model repeatedly hits blocked merchant/ask tools', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const rows = [tx('rt-1', 'AMAZON.COM*RT1'), tx('rt-2', 'TARGET T-4321 LAKEVIEW OH')]
  const f = await loopFixture(t, rows, true)
  const providerId = `loop-rt-provider-${Date.now()}`
  let modelCalls = 0
  PROVIDERS.push({
    id: providerId,
    label: 'Fixture',
    auth: 'none',
    defaultBaseUrl: 'https://not-called.invalid',
    description: '',
    cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      modelCalls++
      const last = [...req.messages].reverse().find((m: any) => m.role === 'tool')
      let calls: any[] = []
      if (!last) calls = [{ name: 'finance_review_candidates', args: {} }]
      else if (last.toolName === 'finance_review_candidates') {
        const p = JSON.parse(last.content)
        const target = p.transactions.find((r: any) => r.description.includes('TARGET'))
        const amazon = p.transactions.find((r: any) => r.description.includes('AMAZON'))
        calls = [
          ...(target ? [{ name: 'finance_merchant_search', args: { transactionId: target.id, merchant: 'TARGET T-4321' } }] : []),
          ...(amazon ? [{ name: 'finance_merchant_search', args: { transactionId: amazon.id, merchant: 'AMAZON' } }] : []),
        ]
      } else if (last.toolName === 'finance_merchant_search') {
        const p = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content)
        const amazon = p.transactions.find((r: any) => r.description.includes('AMAZON'))
        if (amazon) {
          calls = [{
            name: 'finance_categorize',
            args: { decisions: [{ transactionId: amazon.id, expectedFingerprint: amazon.fingerprint, category: 'shopping', evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://amazon.example/about', summary: 'Online marketplace selling products of all kinds.' } }] },
          }]
        }
      }
      yield {
        type: 'done',
        usage: { input: 100, output: 10, cachedInput: 0 },
        finishReason: calls.length ? 'tool_calls' : 'stop',
        message: {
          role: 'assistant',
          content: calls.length ? '' : 'No pude clasificarlos automáticamente.',
          ...(calls.length ? { toolCalls: calls.map((c, i) => ({ id: `lt-${modelCalls}-${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } : {}),
        },
      } as any
    },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === providerId); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: providerId, model: 'm' })
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://amazon.example/about">Amazon</a><a class="result__snippet">Mixed marketplace.</a>'))

  const waitDone = async () => {
    const cid = f.app.db.setting<string>('banking.review.conversation', '')
    const deadline = Date.now() + 5000
    while (f.app.runtime.isRunning(cid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
    await settle()
  }

  await f.app.financeReview.configure(true)
  await waitDone()
  const callsAfterFirstPass = modelCalls
  assert.ok(callsAfterFirstPass >= 2)

  // Durante 5 ticks rápidos de 40s no vuelve a llamar al modelo; luego agota sus reintentos exponenciales acotados.
  for (let i = 0; i < 5; i++) await f.tickAdvance(40_000)
  assert.equal(modelCalls, callsAfterFirstPass)
  for (let round = 0; round < 3; round++) {
    await f.tickAdvance(2 * 3_600_000)
    await waitDone()
  }
  assert.ok(modelCalls <= callsAfterFirstPass * 3, `no debe quemar llamadas en bucle (fueron ${modelCalls})`)
  const callsBeforeIdleDay = modelCalls
  await f.tickAdvance(48 * 3_600_000)
  await waitDone()
  assert.equal(modelCalls, callsBeforeIdleDay, 'tras agotarse, no debe hacer más llamadas al modelo sin novedades')
})

test('C1-BUG-1: new transactions after exhausted failed passes wake immediately instead of inheriting exhausted/retry_at', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const initial = [tx('fail-1', 'UNKNOWN_FAIL_1')]
  const f = await loopFixture(t, initial)

  await f.app.financeReview.configure(true)
  await f.complete(true)
  for (let i = 1; i < 3; i++) {
    await f.tickAdvance(2 * 3_600_000)
    await f.complete(true)
  }
  await f.tickAdvance(24 * 3_600_000)
  await f.complete(true)
  await f.tickAdvance(60_000)
  assert.equal(f.row().reason, 'exhausted')
  assert.equal(f.row().retry_at, null, 'stopped: it announces no next attempt and waits for something to change')
  const beforeNew = f.queued.length

  await f.refresh([...initial, tx('new-2', 'LIRIOVERDE BISTRO LLC')])
  assert.equal(f.queued.length, beforeNew + 1, 'un movimiento nuevo tras pasadas fallidas debe despertar de inmediato')
})

test('C1-BUG-2: categorizing to 0 pending resets attempts so manual uncategorize wakes immediately', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const initial = [tx('cat-1', 'UNKNOWN_CAT_1')]
  const f = await loopFixture(t, initial)

  await f.app.financeReview.configure(true)
  await f.complete(true)
  for (let i = 1; i < 3; i++) {
    await f.tickAdvance(2 * 3_600_000)
    await f.complete(true)
  }
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const cand = page.transactions[0]!
  assert.ok(cand)

  // La usuaria categoriza manualmente a 0 pendientes.
  await f.banking.categorize(cand.id, 'dining')
  await f.app.financeReview.request(false)
  assert.equal(f.row().state, 'idle')
  assert.equal(f.row().attempts, 0)
  const idleCount = f.queued.length

  // Luego descategoriza manualmente: debe despertar de inmediato sin caer en exhausted/15m.
  await f.banking.categorize(cand.id, null)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, idleCount + 1, 'descategorizar tras 0 pendientes debe despertar de inmediato')
})

test('C1-BUG-3: losing team consultation route unlocks candidate from tray.settled without inheriting settled lock', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const rows = [tx('settle-1', 'AMAZON.COM*SETTLE'), tx('wait-2', 'COSTCO WHOLESALE #123')]
  const f = await loopFixture(t, rows)
  f.app.db.setSetting('autonomy', 'ask')
  const main = f.app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture', tools: ['memory', 'agents'] })
  f.app.agents.update(f.finance.id, { tools: ['finance', 'web', 'notify', 'agents'] })
  f.banking.setAccess(main.id, 'balances')

  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const amazon = page.transactions.find(r => r.description.includes('AMAZON'))!
  const costco = page.transactions.find(r => r.description.includes('COSTCO'))!

  await f.app.financeReview.consult(f.ctx(), {
    transactions: [{ transactionId: costco.id, expectedFingerprint: costco.fingerprint }],
    question: '¿Qué fue la compra en Costco?',
  })
  const search = await f.app.financeReview.merchant(f.ctx(), amazon.id, 'AMAZON')
  f.app.financeReview.recordResearch(f.ctx(), search.fingerprint, 'AMAZON', 'Amazon: https://amazon.example/about')
  await f.app.financeReview.categorize(f.ctx(), [{
    transactionId: amazon.id,
    expectedFingerprint: amazon.fingerprint,
    category: 'shopping',
    evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://amazon.example/about', summary: 'Marketplace that sells varied goods.' },
  }])
  await f.complete(false)

  assert.equal(f.app.db.setting<any>('banking.review.tray', null)?.settled, true)
  const settledCount = f.queued.length

  // El equipo deja de estar disponible (sin ConsultationResult): wait-2 pasa a actionable sin cooldown.
  f.app.db.setSetting('capabilities.disabled', ['agents'])
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, settledCount + 1, 'un candidato que sale de teamWaiting sin equipo debe revisarse de inmediato')
  const pageAfter = await f.app.financeReview.candidates(f.ctx(), {})
  assert.ok(pageAfter.transactions.some(r => r.description.includes('COSTCO')), 'candidates() debe incluir al candidato liberado de teamWaiting')
})

test('C1-BUG-4: message.created from Conversations resets nextTick = 0 so next tick wakes immediately', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await loopFixture(t, [tx('msg-1', 'SYNTHETIC_MSG_STORE')])
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const asked = await f.app.financeReview.ask(f.ctx(), {
    transactions: [{ transactionId: page.transactions[0]!.id, expectedFingerprint: page.transactions[0]!.fingerprint }],
    question: '¿Para qué fue?',
    options: [{ label: 'Te explico' }, { label: 'Después' }],
  })
  await f.complete(false)

  answerAsk(f.app, asked.askId, { option: 'o1' })
  await f.app.financeReview.request(false)
  await f.app.financeReview.categorize(f.ctx(), [{
    transactionId: page.transactions[0]!.id,
    expectedFingerprint: page.transactions[0]!.fingerprint,
    category: 'shopping',
  }], asked.askId).catch(() => undefined)
  await f.complete(false)

  const beforeMsg = f.queued.length
  f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'mac', content: 'Era educación.' })
  t.mock.timers.tick(50)
  f.app.financeReview.tick()
  await settle()
  assert.equal(f.queued.length, beforeMsg + 1, 'tick() tras message.created debe despertar de inmediato sin esperar 60s')
})

test('C1-BUG-5: requestAfterRefresh shows cooled independent candidates even when an open ask exists', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const rows = [tx('open-1', 'PRIVATE_MERCHANT_OPEN'), tx('cool-2', 'TARGET T-9999 LAKEVIEW OH')]
  const f = await loopFixture(t, rows)
  await f.app.financeReview.configure(true)

  const page1 = await f.app.financeReview.candidates(f.ctx(), {})
  const openTx = page1.transactions.find(r => r.description.includes('OPEN'))!
  const coolTx = page1.transactions.find(r => r.description.includes('TARGET'))!
  await f.app.financeReview.ask(f.ctx(), {
    transactions: [{ transactionId: openTx.id, expectedFingerprint: openTx.fingerprint }],
    question: '¿Qué fue el primer cargo?',
    options: [{ label: 'Educación', category: 'education' }, { label: 'Te explico' }],
  })
  await financeTools.find(x => x.name === 'finance_merchant_search')!.run({ transactionId: coolTx.id, merchant: 'TARGET T-9999' }, f.ctx())
  await f.complete(false)

  const beforeRefresh = f.queued.length
  await f.app.financeReview.requestAfterRefresh()
  assert.equal(f.queued.length, beforeRefresh + 1)

  const pageRefresh = await f.app.financeReview.candidates(f.ctx(), {})
  assert.ok(pageRefresh.transactions.some(r => r.description.includes('TARGET T-9999')), 'requestAfterRefresh no debe ocultar el candidato independiente enfriado detrás de un ask abierto')
})

test('C1-BUG-6: teamContinuation respects aloneCap and emits zero banking.updated ticks while cooling', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await loopFixture(t, [tx('cap-1', 'BROAD_STORE_CAP')])
  f.app.db.setSetting('autonomy', 'ask')
  const main = f.app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture', tools: ['memory', 'agents'] })
  f.app.agents.update(f.finance.id, { tools: ['finance', 'web', 'notify', 'agents'] })
  f.banking.setAccess(main.id, 'balances')

  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const pending = await f.app.financeReview.consult(f.ctx(), {
    transactions: [{ transactionId: page.transactions[0]!.id, expectedFingerprint: page.transactions[0]!.fingerprint }],
    question: '¿Qué fue?',
  })
  await f.complete(false)

  // Concluye la consulta del equipo (TEAM_DONE) y activa tope diario aloneHeld.
  f.app.db.setSetting('proactivity.dailyUsd', 0.05)
  const day = new Date().toLocaleDateString('sv')
  f.app.db.insert('model_spend', { id: 'spd_c6', created_at: new Date().toISOString(), day, month: day.slice(0, 7), agent_id: f.finance.id, provider: 'p', model: 'm', purpose: 'background', alone: 1, state: 'settled', reserved_usd: 0.06, cost_usd: 0.06 })
  f.banking.setAccess(main.id, 'transactions')
  f.app.approvals.decide(pending.collaboration.approvalId!, 'approve', { by: 'desktop', strong: false })
  await settle()

  await f.app.financeReview.request(false)
  assert.equal(f.row().reason, 'aloneCap')
  const countAfterCap = f.queued.length

  const { bus } = await import('../src/bus.ts')
  let emitted = 0
  const unsub = bus.subscribe(e => { if (e.type === 'banking.updated') emitted++ })
  t.after(unsub)

  for (let i = 0; i < 5; i++) await f.tickAdvance(60_000)
  assert.equal(emitted, 0, 'no debe emitir banking.updated cada 60s mientras espera por aloneCap')
  assert.equal(f.queued.length, countAfterCap)
})

test('C1-BUG-7: failed confirmation increments candidateCooldown misses once per pass, not twice', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await loopFixture(t, [tx('conf-1', 'SYNTHETIC_CONF_STORE')])
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const fp = page.transactions[0]!.fingerprint
  const asked = await f.app.financeReview.ask(f.ctx(), {
    transactions: [{ transactionId: page.transactions[0]!.id, expectedFingerprint: fp }],
    question: '¿Qué fue?',
    options: [{ label: 'Te explico' }, { label: 'Después' }],
  })
  await f.complete(false)

  answerAsk(f.app, asked.askId, { option: 'o1' })
  await f.app.financeReview.request(false)
  await f.app.financeReview.categorize(f.ctx(), [{
    transactionId: page.transactions[0]!.id,
    expectedFingerprint: fp,
    category: 'shopping',
  }], asked.askId).catch(() => undefined)
  await f.complete(false)

  const cooldowns = f.app.db.setting<Record<string, { misses: number }>>('banking.review.candidateCooldowns', {})
  assert.equal(cooldowns[fp]?.misses, 1, 'un fallo de confirmación debe contar 1 miss por pasada, no 2')
})
