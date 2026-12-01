import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { placeIntact, watchPlaceForLaunches } from '../src/place-guard.ts'

afterEach(() => watchPlaceForLaunches(() => true, () => undefined))

test('a helper may be launched while the bundle is the one Faro opened from, and nothing is refused', () => {
  let refused = 0
  watchPlaceForLaunches(() => true, () => void refused++)
  assert.equal(placeIntact(), true)
  assert.equal(refused, 0)
})

test('a swapped bundle launches nothing and is refused the way the watch refuses it', () => {
  let refused = 0
  watchPlaceForLaunches(() => false, () => void refused++)
  assert.equal(placeIntact(), false)
  assert.equal(refused, 1)
})

test('a check that cannot be made launches nothing, and refuses no file for it', () => {
  let refused = 0
  watchPlaceForLaunches(() => {
    throw new Error('stat failed')
  }, () => void refused++)
  assert.equal(placeIntact(), false)
  assert.equal(refused, 0)
})
