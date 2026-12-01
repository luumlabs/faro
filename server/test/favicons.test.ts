import { test } from 'node:test'
import assert from 'node:assert/strict'
import { faviconDomain } from '../src/services/favicons.ts'

test('favicon: only public hostnames are accepted', () => {
  assert.equal(faviconDomain('Fortune.com'), 'fortune.com')
  assert.equal(faviconDomain('www.bbc.co.uk.'), 'www.bbc.co.uk')
  assert.equal(faviconDomain('ñandú.com'), 'xn--and-6ma2c.com')
  for (const bad of ['', 'localhost', 'printer.local', '127.0.0.1', '[::1]', 'example.com:8080', 'example.com/path', 'user@example.com', 'a b.com', 'nodot', 'x.internal', '%2e%2e', 42, undefined]) {
    assert.equal(faviconDomain(bad), undefined, String(bad))
  }
})
