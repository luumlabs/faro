import { test } from 'node:test'
import assert from 'node:assert/strict'
import { htmlFragmentPassage } from '../src/tools/html-fragment-passage.ts'

const doc = 'https://docs.example/manual?version=2'
const extract = (html: string, id: string, query = '', limit = 2800) =>
  htmlFragmentPassage(html, doc + '#' + id, doc, query, limit)?.excerpt

test('a published section contributes its own prose even when an earlier chapter also matches the query', () => {
  const introduction = '<section id="catalog"><h2>Catalog</h2><p>Paper drying chemistry. Copy the previous batch.</p></section>'
  const opening = '<section id="drying"><h2>Drying</h2><p>' + 'Prepare materials according to the instructions. '.repeat(120) + '</p>'
  const evidence = 'Humidity changes the drying time of coated paper. Measure both paper drying and humidity before you proceed.'
  const closing = '<section><h3>Humidity</h3><p>' + evidence + '</p></section></section>'
  const page = introduction + opening + closing + '<section><p>A different chapter.</p></section>'
  for (const width of [320, 1200, 2200, 2800]) {
    const excerpt = extract(page, 'drying', 'paper drying humidity', width)!
    assert.ok(excerpt.includes(evidence))
    assert.ok(excerpt.length <= width)
    assert.doesNotMatch(excerpt, /previous batch|different chapter/)
  }
})

test('Sphinx definition anchors keep associated dd elements, inline punctuation and method boundaries', () => {
  const page = '<dl><dt id="lib.Group"><code>lib.Group</code></dt><dd><p>Holds a set of pending jobs.</p>' +
    '<dl><dt id="lib.Group.start"><code>start()</code></dt><dt>launch()</dt><dd>Starts the job with <code>lib.Context</code>.</dd>' +
    '<dd>It returns the running job.</dd><dt id="lib.Group.stop">stop()</dt><dd>Stops a running job.</dd></dl>' +
    '</dd></dl><p>Unrelated documentation.</p>'
  const method = extract(page, 'lib.Group.start')!
  assert.match(method, /Starts the job with lib\.Context\./)
  assert.match(method, /returns the running job/)
  assert.doesNotMatch(method, /Stops|Holds|Unrelated|launch/)
  const type = extract(page, 'lib.Group')!
  assert.match(type, /Holds a set of pending jobs/)
  assert.doesNotMatch(type, /Unrelated/)
})

test('ordinary headings keep their subsection and stop at a wrapped heading of the same level', () => {
  const page = '<article><h2 id="caf&eacute;">Café</h2><p>Stir the cooled mixture &amp; serve.</p>' +
    '<div><h3>Variations</h3><p>Spices may be added to the mixture.</p></div>' +
    '<div><h2>Other uses</h2><p>A different topic follows.</p></div></article>'
  const excerpt = extract(page, 'caf%C3%A9')!
  assert.match(excerpt, /mixture & serve/)
  assert.match(excerpt, /Spices may be added/)
  assert.doesNotMatch(excerpt, /Other uses|different topic/)
  assert.equal(extract('<h2><a id="x"></a>Ingredients</h2><p>Use mature fruit for this recipe.</p>', 'x'),
    'Ingredients\nUse mature fruit for this recipe.')
  assert.equal(extract('<a name="old"></a> <!-- legacy anchor --> <h3>Advice</h3><p>Let the paper dry overnight.</p>', 'old'),
    'Advice\nLet the paper dry overnight.')
})

test('only unique visible anchors and the original final document can contribute a passage', () => {
  const page = '<h2 id=info>Using a stamp</h2><p>Let the ink dry on the print.</p>'
  assert.ok(htmlFragmentPassage(page, doc+'#info', doc+'#info', '', 80))
  for (const destination of [doc+'#other','https://docs.example/manual?version=3','https://docs.example/new?version=2',
    'http://docs.example/manual?version=2','https://elsewhere.example/manual?version=2']) {
    assert.equal(htmlFragmentPassage(page, doc+'#info', destination, '', 100), undefined)
  }
  for (const id of ['', 'missing', 'Info', '%zz','info:~:text=stamp']) assert.equal(extract(page, id), undefined)
  assert.equal(extract(page + '<section id=info>Duplicated section.</section>', 'info'), undefined)
  assert.equal(extract('<h2 id=info>Heading without content</h2><h2>Another section</h2>', 'info'), undefined)
  assert.equal(extract('<nav>'+page+'</nav><p>Real page somewhere else.</p>', 'info'), undefined)
  assert.equal(extract('<section id=info><nav>Menu text only in this section.</nav></section>', 'info'), undefined)
  assert.equal(extract('<aside hidden>'+page+'</aside>', 'info'), undefined)
  assert.equal(extract('<section id=x><p>Language &amp; writing.</p><span hidden>Hidden aside.</span><a aria-hidden=true>More invisible material</a><script>sample code</script></section>', 'x'), 'Language & writing.')
})

test('input, hierarchy, node, section text and output budgets are enforced', () => {
  const body = '<p id="x">A short readable section of the manual.</p>'
  assert.equal(extract(body+' '.repeat(1_500_000), 'x'), undefined)
  assert.equal(extract('<div>'.repeat(180)+body+'</div>'.repeat(180), 'x'), undefined)
  assert.equal(extract(body+'<br>'.repeat(65_000), 'x'), undefined)
  assert.equal(extract('<section id=x>'+'Printed text. '.repeat(11_000)+'</section>', 'x'), undefined)
  assert.equal(extract(body, 'x', '', 0), undefined)
  assert.ok(extract(body, 'x', '', 12)!.length <= 12)
})

test('explanatory prose following a definition has its own citation, but a precise definition stays put', () => {
  const url = doc + '#library.Binding'
  const def = '<dl><dt id="library.Binding">Binding</dt><dd>Represents a printed volume held together with thread.</dd></dl>'
  const details = '<p>If the thread snaps during stitching, the remaining leaves fall apart.</p>'
  const own = (content: string) => '<section id="sewing"><h2>Bookbinding</h2>' + def + content + '</section>'
  const read = (html: string, q: string) => htmlFragmentPassage(html, url, doc, q, 320)
  assert.equal(read(own(details), 'thread binding represents a printed volume')?.url, url)
  const expanded = read(own(details), 'binding thread snaps remaining leaves')
  assert.equal(expanded?.url, doc + '#sewing')
  assert.match(expanded?.excerpt ?? '', /remaining leaves fall apart/)
  const onlyOneWord = read(own(details), 'thread snaps')
  assert.equal(onlyOneWord?.url, url)
  for (const tail of [
    '<section id="cover">' + details + '</section>',
    '<div><h2>Another subject</h2>' + details + '</div>',
    '<div><dl><dt>Another definition</dt><dd>' + details + '</dd></dl></div>',
    '<p hidden>' + 'remaining leaves snaps' + '</p>',
    '<p>' + 'Other matter. '.repeat(11_000) + '</p>',
  ]) {
    assert.equal(read(own(tail), 'binding thread snaps remaining leaves')?.url, url)
  }
  assert.equal(read(own(details) + '<h2 id="sewing">Duplicate anchor</h2>', 'binding thread snaps remaining leaves')?.url, url)
  assert.equal(extract('<section id="type"><h2>Return</h2><p>None.</p></section>','type'),'Return\nNone.')
})
