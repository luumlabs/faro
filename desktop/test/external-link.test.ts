import { test } from 'node:test'
import assert from 'node:assert/strict'
import { opensOutside } from '../src/external-link.ts'

test('web addresses and mail links leave Faro for her browser and her mail app', () => {
  assert.equal(opensOutside('https://example.com/a?b=1'), true)
  assert.equal(opensOutside('http://example.com'), true)
  assert.equal(opensOutside('mailto:ana@example.com'), true)
  assert.equal(opensOutside('MAILTO:ana@example.com?subject=Hola&body=Qu%C3%A9%20tal'), true)
})

test('nothing else leaves Faro, and a mail link cannot ask for one of her files as an attachment', () => {
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'tel:+34600000000', 'slack://open', 'mailto:a@b.c?attach=/Users/ella/secret.pdf', 'mailto:a@b.c?subject=x&Attachment=/etc/hosts', '', 'faro://x'])
    assert.equal(opensOutside(url), false, url)
  assert.equal(opensOutside(undefined), false)
  assert.equal(opensOutside(42), false)
})
