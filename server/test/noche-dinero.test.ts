import { test } from 'node:test'
import assert from 'node:assert/strict'
import { amountsIn, nightJustified, NIGHT_MONEY_MIN } from '../src/services/attention.ts'

const block = [
  { label: 'Bloquear la tarjeta', then: 'Bloqueo la tarjeta ahora', recommended: true },
  { label: 'Fui yo', then: 'Lo dejo estar', recommended: false },
]

test('amounts in Spanish and English formats', () => {
  assert.deepEqual(amountsIn('cargo de 389 € en aliexpress'), [389])
  assert.deepEqual(amountsIn('1.234,56 eur y $1,299.00'), [1234.56, 1299])
  assert.deepEqual(amountsIn('£ 45,5'), [45.5])
  assert.deepEqual(amountsIn('sin importes'), [])
})

test('a sizable charge she does not recognize may ring at night', () => {
  assert.equal(nightJustified('dinero_movido', '¿Reconoces un cargo de 389 € en AliExpress? Parece fraude.', 'No lo reconoces: bloquear la tarjeta evita más cargos', block), null)
})

test('a small charge waits for her waking up, even if suspicious', () => {
  const why = nightJustified('dinero_movido', 'Cargo sospechoso de 4,99 € en tu tarjeta', 'No lo reconoces', block)
  assert.match(why ?? '', new RegExp(`menos de ${NIGHT_MONEY_MIN}`))
})

test('her own purchase or a receipt waits, however big', () => {
  const opts = [
    { label: 'Ver el pedido', then: 'Abro el pedido', recommended: true },
    { label: 'Nada', then: 'No hago nada', recommended: false },
  ]
  const why = nightJustified('dinero_movido', 'Se cobró tu pedido de 450 € en Decathlon', 'Recibo de tu compra de esta tarde', opts)
  assert.match(why ?? '', /no lo reconozca/)
})
