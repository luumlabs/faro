import { test } from 'node:test'
import assert from 'node:assert/strict'
import { htmlToText } from '../src/tools/web.ts'

/*
 * Audit of 10 Nov 2026, M2: a page is whatever a site sends. 400 KB of «<nav » that never closes held the server for
 * 15 s inside one regex (web_fetch reads up to 3 MB; nothing interrupts a regex). Reading a page is now one walk
 * forward: what it gives for an ordinary page is checked first, then that the worst pages finish at once.
 */

test('htmlToText: an ordinary page reads as before (title, headings, lists, links, no scripts or chrome)', () => {
  const html = `<!doctype html><html><head><title>  Una
    página </title><style>p{color:red}</style></head>
  <BODY class="x">
    <nav><a href="/menu">Menú</a></nav>
    <!-- un comentario <b>con etiquetas</b> -->
    <script>var a = "<p>no</p>"; if (a < 3) {}</script>
    <H1 id="t">Hola &amp; adiós</H1>
    <p>Uno<br>dos &lt;tres&gt; &#233; &#x1F600; &nope;</p>
    <ul><li>Primero</li><li class="b">Segundo <a href="/ver?x=1">ver</a></li></ul>
    <p>Un <a href='https://otra.example/a'><b>enlace</b></a>, un <a href="#ancla">ancla</a>, <a>sin dirección</a>, <a href="mailto:a@b.c">correo</a> y <a href="/vacio"><img src="x"></a>.</p>
    <div>3 < 5 y 7 > 2</div>
    <footer>Pie</footer>
  </BODY></html>`
  const { title, text } = htmlToText(html, 'https://sitio.example/dir/')
  assert.equal(title, 'Una página')
  assert.equal(
    text,
    [
      '# Hola & adiós',
      '',
      'Uno',
      'dos <tres> é 😀 &nope;',
      '',
      '- Primero',
      '',
      '- Segundo ver (https://sitio.example/ver?x=1)',
      '',
      'Un enlace (https://otra.example/a), un ancla , sin dirección , correo y .',
      '',
      // A «<» in running text is text, not the start of a tag that swallows the words up to the next «>».
      '3 < 5 y 7 > 2',
    ].join('\n'),
  )
  // No <body>: the whole text is read; a block never closed keeps its words (only its tag goes).
  assert.deepEqual(htmlToText('<h2>Solo</h2><p>texto</p><script>sin cierre'), { title: '', text: '## Solo\ntexto\nsin cierre' })
  assert.deepEqual(htmlToText(''), { title: '', text: '' })
})

const MB3 = 3_000_000
const fill = (unit: string, size = MB3) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size)
/** Generous for a loaded machine: each of these took minutes (or never ended) before. */
const FAST_MS = 3000

test('htmlToText: 3 MB of openings that never close, of every kind, finish at once', () => {
  const pages: Record<string, string> = {
    nav: fill('<nav '),
    script: fill('<script '),
    'script tags': fill('<script>'),
    comment: fill('<!-- '),
    title: fill('<title '),
    'title tags': fill('<title>'),
    body: fill('<body '),
    'lone <': fill('<'),
    'lone < with a far >': `${fill('< ', MB3 - 1)}>`,
    'a without >': fill('<a '),
    'a href without >': fill('<a href="x" '),
    'a href never closed': fill('<a href="https://x.example/">x'),
    'a href with a body of <': `<a href="https://x.example/">${fill('<', MB3 - 40)}</a>`,
    'a with a body of tags': `<a href="https://x.example/">${fill('<b', MB3 - 40)}</a>`,
    'heading without >': fill('<h1 '),
    'li without >': fill('<li '),
    'br without >': fill('<br '),
    'entities without ;': fill('&amp'),
    'one long entity': `&${fill('a', MB3 - 1)}`,
    'href= inside one tag': `<a ${fill('href="', MB3 - 10)}>x</a>`,
    'nested openings then one close': `${fill('<nav><footer><aside>', MB3 - 6)}</nav>`,
    'body of openings': `<body>${fill('<nav ', MB3 - 20)}</body>`,
    newlines: fill('\n'),
    spaces: fill(' \t'),
  }
  for (const [name, html] of Object.entries(pages)) {
    const start = performance.now()
    const { text } = htmlToText(html, 'https://sitio.example/')
    const ms = performance.now() - start
    assert.ok(ms < FAST_MS, `${name}: ${Math.round(ms)} ms`)
    assert.equal(typeof text, 'string')
  }
})
