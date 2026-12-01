import { test } from 'node:test'
import assert from 'node:assert/strict'
import { strongActions } from '../src/strong-actions.ts'

/** Pretend confirmation and server: what happened, in order. */
function setup(confirmation: 'yes' | 'no' | 'pending' = 'yes') {
  const log: string[] = []
  let release!: () => void
  const deps = {
    confirm: (reason: string) => {
      log.push(`confirm: ${reason}`)
      if (confirmation === 'no') return Promise.reject(new Error('No se pudo confirmar que eres tú'))
      if (confirmation === 'pending') return new Promise<void>((r) => (release = r))
      return Promise.resolve()
    },
    call: async (method: string, path: string, body?: unknown, strong = false) => {
      log.push(`${method} ${path} strong=${strong}`)
      if (path === '/api/approvals?status=pending') return [{ id: 'apr_1', title: 'Enviar en Notas', action: { category: 'mac_sensitive', app: 'Notes' } }]
      if (path === '/api/rules') return [{ id: 'r1', effect: 'ask', category: 'shell' }, { id: 'r2', effect: 'deny', category: 'payments' }]
      return { ok: true, body }
    },
    describeRule: (r: any) => `regla ${r.category}`,
    locale: () => 'es-ES',
  }
  return { log, strong: strongActions(deps), release: () => release() }
}
const strongCalls = (log: string[]) => log.filter((l) => l.endsWith('strong=true'))

test('approving, «Siempre» and «Borrar todo»: the strong token goes only after the confirmation resolves', async () => {
  for (const [decision, rule] of [['approve'], ['always', { conditions: {} }], ['deny'], ['erase', { confirm: 'borrar' }]] as const) {
    const t = setup('pending')
    const done = t.strong.decide('apr_1', decision, rule)
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(strongCalls(t.log), [], `${decision}: nothing strong while she has not confirmed`)
    assert.ok(t.log.some((l) => l.startsWith('confirm:')), decision)
    t.release()
    await done
    assert.equal(strongCalls(t.log).length, 1, decision)
    assert.ok(t.log.findIndex((l) => l.startsWith('confirm:')) < t.log.findIndex((l) => l.endsWith('strong=true')), decision)
  }
})

test('when the confirmation fails nothing strong is sent, in any of the five', async () => {
  const t = setup('no')
  await assert.rejects(t.strong.decide('apr_1', 'approve'), /confirmar/)
  await assert.rejects(t.strong.decide('apr_1', 'always', { conditions: {} }), /confirmar/)
  await assert.rejects(t.strong.decide('apr_1', 'erase', { confirm: 'borrar' }), /confirmar/)
  await assert.rejects(t.strong.setAutonomy('auto'), /confirmar/)
  await assert.rejects(t.strong.deleteRules(['r1']), /confirmar/)
  assert.deepEqual(strongCalls(t.log), [])
  assert.ok(!t.log.some((l) => l.startsWith('POST')), t.log.join('\n'))
})

test('«Automático» asks and sends strong; going back to «Pregúntame antes» sends without it and without asking', async () => {
  const on = setup('pending')
  const p = on.strong.setAutonomy('auto')
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(strongCalls(on.log), [])
  on.release()
  await p
  assert.deepEqual(on.log.slice(-1), ['POST /api/autonomy strong=true'])
  const off = setup('no')
  await off.strong.setAutonomy('ask')
  assert.deepEqual(off.log, ['POST /api/autonomy strong=false'])
  await assert.rejects(off.strong.setAutonomy('whatever'), /Modo inválido/)
})

test('removing rules: the prompt names the rules, then one strong call with exactly those ids; unknown ones send nothing', async () => {
  const t = setup('yes')
  await t.strong.deleteRules(['r1', 'r2', 'ajena'])
  assert.match(t.log.find((l) => l.startsWith('confirm:'))!, /estas 2 reglas.*preguntar regla shell; nunca regla payments/)
  assert.deepEqual(strongCalls(t.log), ['POST /api/rules/delete strong=true'])
  const none = setup('yes')
  assert.deepEqual(await none.strong.deleteRules(['ajena']), { ok: true, deleted: 0 })
  assert.deepEqual(strongCalls(none.log), [])
  await assert.rejects(none.strong.deleteRules([]), /Reglas inválidas/)
})

test('the card for «Siempre» is built from the approval, not from what the page sends', async () => {
  const t = setup('yes')
  const r: any = await t.strong.decide('apr_1', 'always', { conditions: { app: 'Mail', category: 'shell', budget: { period: 'decade', amountCents: 5 } } })
  assert.match(t.log.find((l) => l.startsWith('confirm:'))!, /Enviar en Notas.*regla mac_sensitive/)
  assert.equal(r.body.rule.conditions.budget, undefined)
  assert.equal(r.body.rule.conditions.app, undefined)
})

test('main.ts sends the strong token only through strongActions, with the real confirmation', async () => {
  const { readFileSync } = await import('node:fs')
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  // The three strong handlers do nothing but hand over to it, after the sender check…
  for (const [channel, call] of [['faro:decideStrong', 'strong.decide('], ['faro:setAutonomyStrong', 'strong.setAutonomy('], ['faro:deleteRulesStrong', 'strong.deleteRules(']] as const) {
    const at = main.indexOf(`ipcMain.handle('${channel}'`)
    assert.ok(at > 0, channel)
    const body = main.slice(at, main.indexOf('\n  })', at))
    assert.ok(body.indexOf('isAppWindow(e)') > 0 && body.indexOf('isAppWindow(e)') < body.indexOf(call), channel)
  }
  // …it is given strongConfirm as its confirmation, and no other line of main.ts sends the strong token.
  assert.match(main, /strongActions\(\{ confirm: strongConfirm,/)
  assert.ok(!/server\.call\([^)\n]*,\s*(true|mode === 'auto')\s*\)/.test(main), 'a strong call outside strongActions')
})
