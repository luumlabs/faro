import test from 'node:test'
import assert from 'node:assert/strict'
import { authenticationSafeMessages } from '../src/memory/authentication.ts'

const question = { role: 'assistant', content: 'Dime tu respuesta a la pregunta de seguridad: ¿cuál fue tu primera mascota?' }

for (const content of [
  'No quiero responder. Cancela la recuperación de la cuenta.',
  'Olvida eso. Haz un resumen del informe de prueba.',
  'No guardes respuestas de seguridad.',
  'I will not answer. Cancel the account recovery.',
  'Forget that. Summarize the sample report instead.',
]) {
  test(`authentication context preserves a refusal or new instruction: ${content}`, () => {
    const original = [question, { role: 'user', source: 'mac', content }]
    const filtered = authenticationSafeMessages(original)
    assert.equal(filtered[1]!.content, content)
    assert.equal(original[1]!.content, content)
  })
}

test('authentication context removes a real answer while preserving the next instruction and original', () => {
  const content = 'IRISFAKE\nDespués prepara el informe de prueba en una tabla.'
  const original = [question, { role: 'user', source: 'mac', content }]
  const filtered = authenticationSafeMessages(original)
  assert.doesNotMatch(filtered[1]!.content, /IRISFAKE/)
  assert.match(filtered[1]!.content, /prepara el informe de prueba en una tabla/)
  assert.equal(original[1]!.content, content)
})
