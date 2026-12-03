import assert from 'node:assert/strict'
import test from 'node:test'
import { requestedRelease } from '../src/tools/software-release.ts'
import { appleGuidePassage, appleGuideTarget, isAppleGuide } from '../src/tools/apple-guide.ts'

const origin = 'https://support.apple.com'
const article = origin + '/es-es/guide/ipad/ipad42ab/ipados'
const latest = origin + '/es-es/guide/ipad/usar-ventanas-ipad42ab/27/ipados/27'
const earlier = origin + '/es-es/guide/ipad/usar-dos-apps-ipad42ab/18.0/ipados/18.0'
const question = 'iPadOS 18 abrir dos apps'
const body = '<h1>Usar dos apps</h1><p>Abre el menú multitarea y toca <img alt="Dividir pantalla">. Después elige una segunda aplicación desde el Dock para verla al lado de la primera.</p>'
const source = 'official-docs:apple'
function page(text = body, url = article, selected = latest) {
  return '<html lang="es"><head><link rel="canonical" href="' + url + '"></head><body>' +
    '<nav>Un índice enorme con otras instrucciones</nav><select id="version-dropdown"><option selected data-direct-url="' + selected +
    '"></option></select><div id="article-section"><div><body id="iPad42ab" lang="es-es">' + text + '</body></div></div></body></html>'
}

test('una ficha actual del índice se lee por el identificador estable en su idioma y cita el capítulo abierto', () => {
  const t = appleGuideTarget(latest, 'dos ventanas en iPad', source)!
  assert.equal(t.url, article)
  const canonicalWithSlug = article.replace('/ipad42ab/', '/manejar-ventanas-ipad42ab/')
  assert.ok(t.accepts(canonicalWithSlug))
  const read = appleGuidePassage(page(body, canonicalWithSlug), canonicalWithSlug, t, 'ventanas iPad', 1100)
  assert.equal(read?.url, canonicalWithSlug)
  assert.match(read!.excerpt, /toca\s+Dividir pantalla/)
  assert.doesNotMatch(read!.excerpt, /índice enorme/)
  assert.equal(appleGuidePassage(page(body, article, earlier), article, t, 'ventanas iPad', 1100), undefined)
  assert.equal(appleGuidePassage(page('<h1>Índice</h1><nav>Otras páginas</nav>'), article, t, 'ventanas iPad', 1100), undefined)
})

test('un capítulo de otra edición conserva la dirección final exacta y exige el selector de esa edición', () => {
  const t = appleGuideTarget(earlier, question, source)!
  assert.equal(t.url, earlier)
  assert.ok(t.accepts(earlier.replace('/18.0/ipados/18.0', '/18/ipados/18')))
  for (const wrong of [latest, article, earlier.replace('/18.0/ipados/', '/17/ipados/'), earlier.replace('/es-es/', '/')]) {
    assert.equal(t.accepts(wrong), false)
  }
  assert.equal(appleGuidePassage(page(body, article, earlier), earlier, t, question, 1100)?.url, earlier)
  assert.equal(appleGuidePassage(page(body, article, latest), earlier, t, question, 1100), undefined)
  assert.equal(appleGuidePassage(page(body, latest, earlier), earlier, t, question, 1100), undefined)
  assert.equal(appleGuidePassage(page().replace(' selected ', ' '), earlier, t, question, 1100), undefined)
  assert.equal(appleGuideTarget(article, question, source), undefined)
  assert.equal(appleGuideTarget(latest, question, source), undefined)
  assert.equal(appleGuideTarget(earlier, 'dos ventanas en iPad', 'web')?.url, earlier)
})

test('comprueba el dominio, el idioma y el tema en las redirecciones, la canónica y el cuerpo', () => {
  const t = appleGuideTarget(latest, 'dos ventanas en iPad', source)!
  for (const other of [article.replace('support.apple.com', 'example.org'), article.replace('/es-es/', '/en-us/'),
    article.replace('ipad42ab', 'ipad42ac'), article.replace('/ipad/', '/safari/'), article + '?foo=1', latest]) assert.equal(t.accepts(other), false)
  for (const h of [page().replace('lang="es"', 'lang="en"'), page().replace('lang="es-es"', 'lang="en-us"'),
    page().replace('id="iPad42ab"', 'id="iPad45ab"'), page(body, article.replace('ipad42ab', 'ipad42ac')),
    page().replace('article-section','page-index'), page('<h1>Título sin contenido</h1>'),
    page('<h1>Título</h1><p hidden>Estas instrucciones no se muestran en la página que se ha abierto.</p>'),
    page('<h1>Título</h1><div aria-hidden="true"><li>Estas instrucciones no se muestran en la página que se ha abierto.</li></div>'),
    page('<h1>Índice</h1><p><a href="https://example.org/otros-capitulos-de-la-guia-publica">Otros temas del capítulo que se ha abierto</a></p>')]) {
    assert.equal(appleGuidePassage(h, article, t, 'ventanas iPad', 1100), undefined)
  }
  assert.equal(appleGuideTarget(origin + '/guide/ipad/toc/ipados', 'iPad', source), undefined)
})

test('localiza una operación específica en una tabla larga y conserva su control contiguo', () => {
  const t = appleGuideTarget(article, 'iPad', source)!
  const text = '<h1>Atajos y gestos del teclado en el iPad</h1><p>Atajos y gestos del teclado en el iPad.</p>' +
    '<p>Una operación común sobre un elemento.</p>'.repeat(120) + '<table><tr><td>Siguiente pestaña</td><td>Tecla A</td></tr>' +
    '<tr><td>Pestaña anterior</td><td>Tecla B</td></tr></table>'
  const result = appleGuidePassage(page(text), article, t, 'Atajos y gestos del teclado en el iPad para la siguiente pestaña y pestaña anterior', 360)
  assert.match(result!.excerpt, /Siguiente pestaña\s+Tecla A\s+Pestaña anterior\s+Tecla B/)
})

test('las variantes del enlace sólo leen el mismo tema regional y dejan fuera los parámetros con significado desconocido', () => {
  const regional = earlier.replace('/es-es/', '/es-mx/')
  const tagged = regional + '/?utm_medium=chat'
  const target = appleGuideTarget(tagged, question, 'web')!
  assert.equal(target.url, regional)
  assert.equal(target.accepts(earlier), false)
  const localPage = page(body, article.replace('/es-es/', '/es-mx/'), regional).replace('lang="es-es"', 'lang="es-mx"')
  assert.equal(appleGuidePassage(localPage, tagged, target, question, 1000)?.url, regional + '/')
  assert.equal(appleGuidePassage(localPage.replace('lang="es-mx"', 'lang="es-es"'), tagged, target, question, 1000), undefined)
  assert.equal(isAppleGuide(regional + '?version=4'), true)
  assert.equal(appleGuideTarget(regional + '?version=4', question, 'web'), undefined)
})

test('el selector confirma la edición y la prosa del capítulo confirma qué instrucciones ofrece', () => {
  const question = 'iPadOS 18 open two apps in Split View'
  const release = requestedRelease(question)!
  const target = appleGuideTarget(earlier, question, source)!
  function read(text: string) {
    const html = page('<h1>Open two apps in Split View</h1><p>' + text + '</p>', article, earlier)
    return appleGuidePassage(html, earlier, target, question, 1100, release)
  }
  assert.equal(read('This directory lists a tutorial on another page. Read <a href="/tutorial">Open two apps in Split View</a> for the instructions.'), undefined)
  assert.equal(read('On macOS 15 open two apps in Split View by holding the green window button on your Mac.'), undefined)
  assert.match(read('Tap the three dots, select Split View and open the second app alongside the first one.')?.excerpt ?? '', /Tap the three dots/)
})
