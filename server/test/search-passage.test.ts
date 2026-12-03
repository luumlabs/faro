import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchPassage } from '../src/tools/search-passage.ts'

test('deep evidence can come from a late passage in a long manual and retains the original wording', () => {
  const original = 'Un checkpoint copia las páginas del WAL al archivo de la base de datos.'
  const text = 'Introducción. '.repeat(160) + original + ' Más detalles.'.repeat(30)
  const excerpt = searchPassage(text, '¿Qué copia del WAL hace un checkpoint?', 280)
  assert.ok(excerpt.includes(original))
  assert.ok(text.includes(excerpt.replace(/^… /, '').replace(/ …$/, '')))
  assert.ok(excerpt.length <= 280)
})

test('URL tracking text cannot win over written evidence and equal passages keep their original order', () => {
  const footer = ' https://docs.example/foreign/key/checks '
  const line = 'foreign key checks determine whether the insert can proceed.'
  const text = footer.repeat(22) + line + ' unchanged'.repeat(60)
  assert.match(searchPassage(text, 'foreign key checks', 250), /determine whether the insert/)
  assert.equal(searchPassage('A short article.', 'content', 250), 'A short article.')
  assert.ok(searchPassage('An introduction. '.repeat(50), 'other topic', 200).startsWith('An introduction.'))
})

test('links in the contents and URLs straddling a window yield to the complete explanatory sentence', () => {
  const target = 'A passive checkpoint copies committed database pages from the WAL file without waiting for other writers.'
  const filler = 'This chapter describes preparation and the available settings. '
  for (const width of [2200, 2800]) {
    const doc = '# Contents\n\n- [Passive checkpoint](#p)\n- [WAL](#w)\n\n' + filler.repeat(16) +
      'https://docs.example/' + 'x'.repeat(width) + '/passive/checkpoint/wal ' +
      filler.repeat(98) + target + ' ' + filler.repeat(28)
    const excerpt = searchPassage(doc, 'passive checkpoint WAL', width)
    assert.ok(excerpt.includes(target))
    assert.ok(doc.includes(excerpt.replace(/^… /, '').replace(/ …$/, '')))
    assert.ok(excerpt.length <= width)
  }
})

test('written Markdown link labels can supply evidence while their destinations are ignored', () => {
  const claim = 'A [passive checkpoint](https://publisher.example/c1) copies pages from the [WAL](https://publisher.example/v2) without waiting for other writers.'
  const doc = 'Overview of the manual and related areas. '.repeat(150) + claim + ' More details.'.repeat(60)
  assert.ok(searchPassage(doc, 'passive checkpoint WAL', 2200).includes(claim))
})

test('a Spanish query selects an English explanatory passage with its original wording', () => {
  const detail = 'Git bisect uses binary search to locate the change that introduced a regression.'
  const doc = 'Git bisect supports several options for choosing labels. '.repeat(72) + detail + ' Additional sections follow.'.repeat(36)
  const excerpt = searchPassage(doc, 'Git bisect búsqueda binaria de un cambio', 300)
  assert.ok(excerpt.includes(detail))
  assert.ok(doc.includes(excerpt.replace(/^… /, '').replace(/ …$/, '')))
})
