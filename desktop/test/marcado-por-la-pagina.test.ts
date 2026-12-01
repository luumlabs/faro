import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clickProbe, pageLib, setValue, typePrep } from '../src/agent-page.ts'
import { Button, Field, oneElementPage } from './support/pagina-de-un-campo.ts'

/*
 * What the page only says of an element (aria-disabled, readonly, aria-readonly) does not stop the agent: a button
 * marked disabled may be the one that shows why the form is not ready, and a field marked read-only may take a value
 * all the same. The press or the typing is done and the agent is told what the page marks. What the browser itself
 * keeps from the pointer or the keys (`disabled`) is still waited for, as before. Invented data.
 */

const lib = pageLib() as any
const on = (el: Field) => ({ ...lib, findRef: () => el, deepHit: () => el, reaches: () => true, describeShort: () => 'Importe' })
const marked = <T extends Field>(el: T, attributes: Record<string, string>, props: Partial<Field> = {}) => Object.assign(el, props, { attributes })

test('the page code tells what the browser keeps from a press or the keys from what the page only marks', () => {
  assert.deepEqual([clickProbe(on(marked(new Button(), { 'aria-disabled': 'true' })), { ref: 'e1' })].map((p: any) => [p.disabled, p.marked]), [[false, 'disabled']])
  assert.deepEqual([clickProbe(on(marked(new Button(), {}, { disabled: true })), { ref: 'e1' })].map((p: any) => [p.disabled, p.marked]), [[true, undefined]])
  assert.equal((clickProbe(on(marked(new Field(), {}, { readOnly: true })), { ref: 'e1' }) as any).marked, 'readonly')
  assert.equal((clickProbe(on(marked(new Field(), { 'aria-readonly': 'true' })), { ref: 'e1' }) as any).marked, 'readonly')
  for (const el of [marked(new Field(), {}, { readOnly: true }), marked(new Field(), { 'aria-readonly': 'true' }), marked(new Field(), { 'aria-disabled': 'true' })]) {
    assert.equal(typePrep(on(el), { ref: 'e1', append: false, main: true }), 'focused')
    assert.equal(setValue(on(el), { ref: 'e1', text: 'hola', append: false }), 'ok')
    assert.equal(el.value, 'hola')
  }
  assert.equal(typePrep(on(marked(new Field(), {}, { disabled: true })), { ref: 'e1', append: false, main: true }), 'disabled')
})

test('browser_click on a button the page marks aria-disabled presses it, and says what the page marks', async () => {
  const page = await oneElementPage('https://tienda.example/pedido', marked(new Button(), { 'aria-disabled': 'true' }))
  const r = await page.click()
  assert.equal(page.pressed.length, 1)
  assert.match(String(r.content), /La página marca ese elemento como desactivado \(aria-disabled\): se pulsó igualmente/)
})

test('browser_click on a button the browser keeps disabled waits for it, and presses nothing', async () => {
  const page = await oneElementPage('https://tienda.example/pedido', marked(new Button(), {}, { disabled: true }))
  await assert.rejects(page.click(), /está desactivado/)
  assert.equal(page.pressed.length, 0)
})

for (const [what, attributes, props, said] of [
  ['readonly', {}, { readOnly: true }, 'de solo lectura'],
  ['aria-readonly', { 'aria-readonly': 'true' }, {}, 'de solo lectura'],
  ['aria-disabled', { 'aria-disabled': 'true' }, {}, 'desactivado'],
] as const) {
  test(`browser_type into a field marked ${what} writes the text, and says what the page marks`, async () => {
    const page = await oneElementPage('https://tienda.example/pedido', marked(new Field(), { ...attributes }, props))
    const r = await page.type('Calle Mayor 5')
    assert.equal(page.element.value, 'Calle Mayor 5')
    assert.match(String(r.content), new RegExp(`La página marca ese campo como ${said}[^:]*: se escribió igualmente`))
  })
}

test('browser_type into a field the browser keeps disabled writes nothing', async () => {
  const page = await oneElementPage('https://tienda.example/pedido', marked(new Field(), {}, { disabled: true }))
  await assert.rejects(page.type('Calle Mayor 5'), /deshabilitado/)
  assert.equal(page.element.value, '')
})
