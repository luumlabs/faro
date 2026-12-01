import { test } from 'node:test'
import assert from 'node:assert/strict'
import { codesIn, isMoneyCode, noteHerCodes } from '../src/tools/her-codes.ts'
import { composedCodeMessages, joinedCode } from './support/code-messages.ts'

/*
 * The reader of her codes (server/src/tools/her-codes.ts) on messages nobody tuned it to: a seeded sample of code
 * messages composed from who sends them, how they give the code, what stands beside it (a date, an order, a card's end,
 * a postcode, a room, a phone, an amount), one line or many, a window with another message's code before it, and a
 * payment said far from its code, in Spanish and in English (test/support/code-messages.ts). What each must give is
 * known by construction: every code kept, no other figure kept, a payment's code flagged as one and no other.
 */

for (const family of ['first', 'second'] as const) {
  test(`composed code messages (${family} family): every code is kept, nothing beside it is, and a payment's code is flagged`, () => {
    const wrong: string[] = []
    for (const [n, m] of composedCodeMessages(20261123, 3000, family).entries()) {
      const kept = [...codesIn(m.text).keys()].map(joinedCode)
      const conversation = `cnv_compuestos_${family}_${n}`
      noteHerCodes(conversation, m.text, m.sender)
      for (const code of m.codes) if (!kept.includes(code)) wrong.push(`lost ${code} (${m.what}): ${JSON.stringify(m.text)}`)
      for (const figure of m.not) if (kept.includes(figure)) wrong.push(`kept ${figure} (${m.what}): ${JSON.stringify(m.text)}`)
      for (const code of m.codes) {
        if (m.money === true && !isMoneyCode(conversation, code)) wrong.push(`not a payment's ${code} (${m.what}): ${JSON.stringify(m.text.slice(0, 200))}`)
        if (m.money === false && isMoneyCode(conversation, code)) wrong.push(`taken for a payment's ${code} (${m.what}): ${JSON.stringify(m.text)}`)
      }
    }
    assert.deepEqual(wrong, [])
  })
}
