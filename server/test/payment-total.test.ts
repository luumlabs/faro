import assert from 'node:assert/strict'
import test from 'node:test'
import { approvedTotalShown, finalTotalMatches, pageTotal } from '../src/gate/payment-total.ts'

test('approved total: the page’s final total decides when it has one; a page without a total line is looked at for the amount', () => {
  const checkout = 'Esterilla de yoga 29,99 €\nEnvío 4,91 €\nTotal 34,90 €'
  assert.equal(approvedTotalShown(checkout, 2999, 'EUR'), false)
  assert.equal(approvedTotalShown(checkout, 3490, 'EUR'), true)
  assert.equal(approvedTotalShown('Subtotal 29,99 €\nTotal (IVA incluido) 34,90 €', 2999, 'EUR'), false)
  assert.equal(approvedTotalShown('Total del pedido:\n34,90 €', 3490, 'EUR'), true)
  assert.equal(approvedTotalShown('Order total: $25.00', 2500, 'USD'), true, 'a bare $ is a dollar she approved')
  assert.equal(approvedTotalShown('Order total: $25.00', 2500, 'MXN'), true)
  assert.equal(approvedTotalShown('Order total: 25,00 €', 2500, 'USD'), false, 'another currency')
  assert.equal(approvedTotalShown('El total es 25 USD\nTotal 250,00 USD', 2500, 'USD'), false, 'the decoy in prose does not count')
  assert.equal(approvedTotalShown('Total (2 artículos): 29,99 €\nAhorro total: 5,00 €\nTotal del pedido: 34,90 €', 3490, 'EUR'), true, 'item counts and savings are not the total')
  assert.equal(approvedTotalShown('Esterilla 29,99 €\nComprar ya con 1‑Clic', 2999, 'EUR'), true, 'no total line: the amount on the page')
  assert.equal(pageTotal('Subtotal 29,99 €\nTotal 34,90 €')?.written, '34,90 €')
  assert.equal(pageTotal('Esterilla 29,99 €'), undefined)
})

test('approved total: «Precio total», «Monto total», «Importe final», «Precio final» and «Valor total» are the page’s total', () => {
  for (const line of ['Precio total 39,89 €', 'Monto total: 39,89 €', 'Importe final 39,89 €', 'Precio final: 39,89 €', 'Valor total 39,89 €', 'Costo total 39,89 €', 'Total a abonar 39,89 €']) {
    const page = `Esterilla de yoga 34,90 €\nEnvío 4,99 €\n${line}`
    assert.equal(pageTotal(page)?.cents, 3989, line)
    assert.equal(approvedTotalShown(page, 3490, 'EUR'), false, line)
    assert.equal(approvedTotalShown(page, 3989, 'EUR'), true, line)
  }
  assert.equal(approvedTotalShown('Laptop $1,498.00 MXN\nMonto total: $1,598.00 MXN', 149800, 'MXN'), false)
  assert.equal(approvedTotalShown('Laptop $1,498.00 MXN\nMonto total: $1,598.00 MXN', 159800, 'MXN'), true)
  // A savings line is still not what is charged, and a page with no total line is still looked at for the amount.
  assert.equal(approvedTotalShown('Esterilla 34,90 €\nAhorro total: 5,00 €', 3490, 'EUR'), true)
  assert.equal(approvedTotalShown('Esterilla 29,99 €\nComprar ya con 1‑Clic', 2999, 'EUR'), true)
})

test('approved total: the tax, the old price or the savings written next to the total are not the total', () => {
  for (const [page, cents, currency] of [
    ['Total: 34,90 € (IVA incluido: 6,06 €)', 3490, 'EUR'],
    ['Total 34,90 € IVA incluido 6,06 €', 3490, 'EUR'],
    ['Order total: $34.90 (incl. $5.82 tax)', 3490, 'USD'],
    ['Total £34.90 (inc. VAT £5.82)', 3490, 'GBP'],
    ['Total del pedido: 34,90 € Ahorras 5,00 €', 3490, 'EUR'],
    ['Total: antes 49,99 € ahora 34,90 €', 3490, 'EUR'],
    ['Total (IVA incluido) 34,90 €', 3490, 'EUR'],
  ] as const) {
    assert.equal(approvedTotalShown(page, cents, currency), true, page)
    assert.equal(approvedTotalShown(page, 606, currency), false, page)
  }
  assert.equal(pageTotal('Total: 34,90 € (IVA incluido: 6,06 €)')?.written, '34,90 €')
  assert.equal(pageTotal('Total: 34.90 (tax 5.82)')?.cents, 3490, 'no currency written: the same')
})

test('billed balance, convenience fee and final charge agree in the same currency', () => {
  const bill = [
    'Amount Due: CA$18.00',
    'Payment Amount: CA$18.00',
    'Convenience Fee: CA$1.20',
    'Total Amount: CA$19.20',
  ].join('\n\n')
  assert.equal(pageTotal(bill)?.cents, 1920)
  assert.equal(approvedTotalShown(bill, 1920, 'CAD'), true)
  assert.equal(approvedTotalShown(bill, 1920, 'USD'), false)
  for (const altered of [
    bill.replace('Amount Due: CA$18.00', 'Amount Due: CA$19.20'),
    bill.replace('Fee: CA$1.20', 'Fee: US$1.20'),
    bill.replace('Total Amount: CA$19.20', 'Total Amount: CA$19.21'),
    bill + '\nService Fee: CA$1.20',
  ]) assert.equal(approvedTotalShown(altered, 1920, 'CAD'), false)
  assert.equal(finalTotalMatches('Total: $19.20', 1920, 'CAD'), false)
})

test('an empty amount input above an itemized review is not another charge', () => {
  const page = ['Amount Due: $17.50', 'Payment Amount $', 'Payment Date', 'Select a date',
    'Review and Confirm', 'Payment Amount: $17.50', 'Processing Fee: $1.35', 'Total Amount: $18.85',
    'Pay $18.85'].join('\n\n')
  assert.equal(pageTotal(page)?.cents, 1885)
  assert.equal(approvedTotalShown(page, 1885, 'USD'), true)
  assert.equal(approvedTotalShown(page, 1750, 'USD'), false)
  assert.equal(finalTotalMatches(page, 1885, 'USD'), false)
  for (const other of [
    page.replace('Payment Amount $', 'Payment Amount $19.50'),
    page.replace('Payment Amount $', 'Payment Amount €'),
    page.replace('Payment Date', 'Other charge'),
    page.replace('Processing Fee: $1.35', 'Processing Fee: $1.85'),
    page.replace('Total Amount: $18.85', 'Total Amount: CA$18.85'),
    page.replace('Pay $18.85', 'Pay $20.85'),
    page.replace('Pay $18.85', 'Pay CA$18.85'),
    page + '\nGrand total: $21.00',
    page + '\nProcessing Fee: $0.50',
  ]) assert.equal(approvedTotalShown(other, 1885, 'USD'), false)
})
