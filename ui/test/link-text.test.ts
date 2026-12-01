import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keepsAttr, linkText } from '../src/components/markdown.ts'

/*
 * A link in an answer shows where it really goes (security review of the new interface, M2): its words and its
 * destination are chosen separately by whoever wrote the answer, and the old numbered-links list that showed each
 * real host is gone.
 */

test('words that are another site\'s address are replaced by the real host', () => {
  assert.equal(linkText('https://mibanco.com/login', 'https://evil.example/login'), 'evil.example')
  assert.equal(linkText('mibanco.com', 'https://evil.example/'), 'evil.example')
  assert.equal(linkText('www.mibanco.com/acceso', 'http://evil.example/x'), 'evil.example')
  // A name tucked before an «@» is not the host.
  assert.equal(linkText('https://mibanco.com@evil.example/', 'https://mibanco.com@evil.example/'), 'evil.example')
  // A look-alike name in another script is shown as what it is.
  assert.equal(linkText('https://mibаnco.com', 'https://mibаnco.com'), new URL('https://mibаnco.com').hostname)
})

test('an address that matches where it goes, and ordinary words, are left as written', () => {
  assert.equal(linkText('https://mibanco.com/login', 'https://mibanco.com/login'), 'https://mibanco.com/login')
  assert.equal(linkText('mibanco.com', 'https://www.mibanco.com/x'), 'mibanco.com')
  assert.equal(linkText('google.com', 'https://accounts.google.com/'), 'google.com')
  assert.equal(linkText('este artículo', 'https://elpais.com/a'), 'este artículo')
  assert.equal(linkText('Escríbeme', 'mailto:ana@example.com'), 'Escríbeme')
})

test('words that mention another site keep reading as written, with the real host after them', () => {
  assert.equal(linkText('Entra en mibanco.com aquí', 'https://evil.example/'), 'Entra en mibanco.com aquí (evil.example)')
  assert.equal(linkText('informe.pdf', 'https://drive.example.com/f/1'), 'drive.example.com')
  assert.equal(linkText('tu banco', 'https://user:pw@evil.example/'), 'tu banco (evil.example)')
})

test('marks that reorder text on screen are dropped from a link\'s words', () => {
  assert.equal(linkText('abc\u202Egro.knab\u202C', 'https://elpais.com/'), 'elpais.com')
  assert.equal(linkText('lee \u202Eesto\u202C', 'https://elpais.com/'), 'lee esto')
})

test('an answer cannot write a link\'s tooltip', () => {
  assert.equal(keepsAttr('a', 'title', 'https://mibanco.com/login'), false)
  assert.equal(keepsAttr('a', 'href', 'https://evil.example/'), true)
  assert.equal(keepsAttr('a', 'href', 'javascript:alert(1)'), false)
})

test('a lookalike dot or an invisible character inside the words does not hide the address (A078, A145)', () => {
  for (const dot of ['․', '。', '．', '｡']) {
    assert.equal(linkText(`mibanco${dot}com/login`, 'https://evil.example/login'), 'evil.example', `U+${dot.codePointAt(0)!.toString(16)}`)
    assert.equal(linkText(`Entra en mibanco${dot}com aquí`, 'https://evil.example/'), `Entra en mibanco${dot}com aquí (evil.example)`)
  }
  for (const mark of ['​', '­', '⁠', '﻿', '‌']) {
    assert.equal(linkText(`mibanco${mark}.com`, 'https://evil.example'), 'evil.example')
    assert.equal(linkText(`mibanco.c${mark}om`, 'https://evil.example'), 'evil.example')
    assert.equal(linkText(`Entra en mibanco${mark}.com`, 'https://evil.example/'), 'Entra en mibanco.com (evil.example)')
  }
  // The same site written with them still reads as written, minus the invisible mark.
  assert.equal(linkText('mibanco․com', 'https://mibanco.com/x'), 'mibanco․com')
  assert.equal(linkText('mibanco​.com', 'https://mibanco.com/x'), 'mibanco.com')
})
