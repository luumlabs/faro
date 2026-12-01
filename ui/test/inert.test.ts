import { test } from 'node:test'
import assert from 'node:assert/strict'
import { InertLedger } from '../src/components/inert.ts'

/*
 * One `inert` for the whole app (C10): layers open and close in any order and never leave something inert, nor
 * take away an `inert` that was there before them. The ledger is pure; the page applies what it returns.
 */

/** A tiny page: elements are names, `inert` is a set, and each layer applies what the ledger says. */
function page(preset: string[] = []) {
  const inert = new Set(preset)
  const ledger = new InertLedger<string>()
  const open = (outside: string[]) => {
    const { set, release } = ledger.acquire(outside, (el) => inert.has(el))
    for (const el of set) inert.add(el)
    return () => {
      for (const el of release()) inert.delete(el)
    }
  }
  return { inert, ledger, open }
}

test('one layer: what is outside goes inert and comes back when it closes', () => {
  const p = page()
  const close = p.open(['tabs', 'tabbar', 'banner'])
  assert.deepEqual([...p.inert].sort(), ['banner', 'tabbar', 'tabs'])
  close()
  assert.equal(p.inert.size, 0)
})

test('two layers closed in the order they opened: the first to close does not wake what the second still covers', () => {
  const p = page()
  // A sheet over the live view: the sheet makes the tabs and the live view inert…
  const closeLive = p.open(['tabs', 'tabbar'])
  const closeSheet = p.open(['tabs', 'tabbar', 'live'])
  closeLive()
  assert.deepEqual([...p.inert].sort(), ['live', 'tabbar', 'tabs'], 'the sheet is still open')
  closeSheet()
  assert.equal(p.inert.size, 0)
})

test('two layers closed in reverse order: nothing left inert, nothing alive too soon', () => {
  const p = page()
  const closeSheet = p.open(['tabs', 'tabbar'])
  const closeDialog = p.open(['tabs', 'tabbar', 'sheet'])
  closeDialog()
  assert.deepEqual([...p.inert].sort(), ['tabbar', 'tabs'], 'the sheet is alive again, the tabs stay under it')
  assert.equal(p.ledger.count('tabs'), 1)
  closeSheet()
  assert.equal(p.inert.size, 0)
})

test('an inert that was already there (the folded part of the work sheet) is never taken away', () => {
  const p = page(['ws-more'])
  const close = p.open(['ws-more', 'tabs'])
  assert.equal(p.ledger.count('ws-more'), 0, 'not counted')
  close()
  assert.ok(p.inert.has('ws-more'), 'still inert, as its owner left it')
  assert.ok(!p.inert.has('tabs'))
})

test('closing twice, or an element listed twice, does not unbalance the count', () => {
  const p = page()
  const a = p.open(['tabs', 'tabs'])
  const b = p.open(['tabs'])
  assert.equal(p.ledger.count('tabs'), 2)
  a()
  a()
  assert.ok(p.inert.has('tabs'), 'b still holds it')
  b()
  assert.equal(p.inert.size, 0)
})
