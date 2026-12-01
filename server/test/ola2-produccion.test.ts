import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
process.env.FARO_DISABLE_CLI_SEARCH = '1'

const { App } = await import('../src/app.ts')
const { pageTotal } = await import('../src/gate/payment-total.ts')
const { applySetting, SettingRefused } = await import('../src/settings/registry.ts')
const { hostAllowed } = await import('../src/api/auth.ts')
const { textFromAttributedBody } = await import('../src/tools/apple.ts')
const { asksToKeep, actionable, asksToForget, retracts } = await import('../src/memory/sensitive.ts')
const { ChallengeSessions } = await import('../src/services/challenge-session.ts')

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-ola2-'))
  dirs.push(d)
  return d
}

test('payment-total ignores non-currency 3-letter tokens like IVA/VAT/TAX/DUE/PAY', () => {
  const es = pageTotal('Total IVA 34,90 €')
  assert.equal(es?.cents, 3490)
  assert.equal(es?.currency, 'EUR')

  const en = pageTotal('Amount due: VAT 12.50 USD')
  assert.equal(en?.cents, 1250)
  assert.equal(en?.currency, 'USD')

  const bareTax = pageTotal('Total TAX 49.00')
  assert.equal(bareTax?.cents, 4900)
  assert.equal(bareTax?.currency, undefined, 'TAX must not be parsed as an ISO currency')
})

test('settings registry: useCodes can be turned OFF from chat (but not ON) and memoryModel validates schema', () => {
  const app = new App({ dataDir: tmp() })
  try {
    const desktop = { by: 'api' as const, who: { kind: 'desktop' as const, strong: false } }
    const agent = { by: 'agent' as const, agentId: 'agt_1', conversationId: 'cnv_1', messageId: 'msg_1' }

    // Turn ON from desktop succeeds
    applySetting(app, 'useCodes', true, desktop)
    assert.equal(app.db.setting('codes.allowed', false), true)

    // Turn OFF from chat succeeds now that who='chat' + whoFor guards turning ON
    applySetting(app, 'useCodes', false, agent)
    assert.equal(app.db.setting('codes.allowed', false), false)

    // Turn ON from chat must still be refused
    assert.throws(() => applySetting(app, 'useCodes', true, agent), SettingRefused)

    // memoryModel rejects arbitrary junk and empty provider/model
    assert.throws(() => applySetting(app, 'memoryModel', 'not-an-object', desktop), SettingRefused)
    assert.throws(() => applySetting(app, 'memoryModel', { provider: '', model: 'm' }, desktop), SettingRefused)
    assert.throws(() => applySetting(app, 'memoryModel', { provider: 'deepseek', model: '' }, desktop), SettingRefused)
    applySetting(app, 'memoryModel', { provider: 'deepseek', model: 'deepseek-chat' }, desktop)
    assert.deepEqual(app.db.setting('memory.model', null), { provider: 'deepseek', model: 'deepseek-chat' })
    applySetting(app, 'memoryModel', null, desktop)
    assert.equal(app.db.setting('memory.model', null), null)
  } finally {
    void app.stop()
  }
})

test('hostAllowed rejects [::1]evil.com and accepts [::1] with or without port', () => {
  assert.equal(hostAllowed('[::1]'), true)
  assert.equal(hostAllowed('[::1]:47820'), true)
  assert.equal(hostAllowed('127.0.0.1:47820'), true)
  assert.equal(hostAllowed('localhost:47820'), true)
  assert.equal(hostAllowed('[::1]evil.com'), false)
  assert.equal(hostAllowed('[::1]:abc'), false)
  assert.equal(hostAllowed('evil.com'), false)
})

test('textFromAttributedBody safely handles truncated 0x81 and 0x82 length prefixes without throwing', () => {
  const trunc16 = Buffer.concat([Buffer.from('NSString\x00\x2b\x81\x05', 'binary')])
  assert.equal(textFromAttributedBody(trunc16), '')

  const trunc32 = Buffer.concat([Buffer.from('NSString\x00\x2b\x82\x05\x00', 'binary')])
  assert.equal(textFromAttributedBody(trunc32), '')

  const ok = Buffer.concat([Buffer.from('NSString\x00\x2b\x04hola', 'binary')])
  assert.equal(textFromAttributedBody(ok), 'hola')
})

test('sensitive.ts recognizes English keep, actionable, forget and retract phrasing', () => {
  assert.equal(asksToKeep(['Please remember this for future reference']), true)
  assert.equal(actionable('She is lactose free and allergic to peanuts'), true)
  assert.equal(asksToForget("Don't save this in your memory"), true)
  assert.equal(retracts('Never mind, forget what I said'), true)
})

test('db.tx supports nested SAVEPOINT rollback without corrupting outer transaction', async () => {
  const app = new App({ dataDir: tmp() })
  try {
    app.db.tx(() => {
      app.db.setSetting('ola2.outer', 'kept')
      assert.throws(() => {
        app.db.tx(() => {
          app.db.setSetting('ola2.inner', 'should_rollback')
          throw new Error('inner boom')
        })
      }, /inner boom/)
    })
    assert.equal(app.db.setting('ola2.outer', ''), 'kept')
    assert.equal(app.db.setting('ola2.inner', ''), '')
  } finally {
    await app.stop()
  }
})

test('ChallengeSessions.touch never resurrects an expired human lease', async () => {
  const app = new App({ dataDir: tmp() })
  try {
    const cs = new ChallengeSessions({ db: app.db, bridge: app.bridge, idleTtlMs: 5000, maxTtlMs: 10_000, watchMs: 0 })
    const expiredAt = Date.now() - 1000
    ;(cs as any).live.set('cnv_cs', {
      id: 'chl_test_1',
      conversationId: 'cnv_cs',
      state: 'human',
      expiresAt: expiredAt,
      maxExpiresAt: Date.now() + 60_000,
    })
    cs.touch('cnv_cs')
    assert.equal((cs as any).live.get('cnv_cs').expiresAt, expiredAt, 'touch must not extend an expired human lease')
    assert.equal(cs.isLive('cnv_cs'), false)
  } finally {
    await app.stop()
  }
})
