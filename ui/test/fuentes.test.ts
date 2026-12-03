import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sourcesOf } from '../src/components/chat/thread.ts'
import type { Message } from '../src/api/store.ts'

/*
 * Where an answer came from (from the Open WebUI review, 12 Nov 2026): under a turn's last answer, the sites it read
 * for it. The work line already lists every step, folded; this is the short version, in sight.
 */

let seq = 0
const said = (calls: { name: string; url?: string }[]): Message => ({ id: `m${++seq}`, seq, conversationId: 'c', role: 'assistant', content: '', reasoning: '', source: 'agent', hidden: false, createdAt: '', toolCalls: calls.map((c, i) => ({ id: `c${seq}_${i}`, name: c.name, arguments: JSON.stringify(c.url ? { url: c.url } : {}) })) })
const result = (m: Message, i: number, content: string): Message => ({ id: `r${++seq}`, seq, conversationId: 'c', role: 'tool', content, reasoning: '', source: 'tool', hidden: false, createdAt: '', toolCallId: m.toolCalls![i]!.id, toolName: m.toolCalls![i]!.name })
const page = (title: string, url: string) => `Ahora en: ${title} — ${url}\n\n## Texto\n…`

test('verified manual sections on one site each open their exact address; ordinary fragments are still removed', () => {
  const call = said([{ name: 'web_search' }])
  const base = 'https://docs.swift.org/6.4/documentation/the-swift-programming-language/concurrency'
  const receipt = result(call, 0, ['Actors', 'Global-Actors'].map(t => '- ' + t + ' — ' + base + '#' + t).join('\n'))
  const sections = [{ url: base + '#Actors', heading: 'Actors', read: true },
    { url: base + '#Global-Actors', heading: 'Global Actors', read: true }]
  assert.deepEqual(sourcesOf([call, { ...receipt, sourceSections: sections }]).map(s => [s.url, s.section]),
    sections.map(s => [s.url, s.heading]))
  assert.deepEqual(sourcesOf([call, receipt]).map(s => s.url), [base])
  const mixed = { ...receipt, content: receipt.content + '\n- Revista — https://revista.example/actores', sourceSections: sections }
  assert.deepEqual(sourcesOf([call, mixed]).map(s => s.url), [sections[0]!.url, 'https://revista.example/actores', sections[1]!.url])
})

test('the pages it really read, by where they landed, one per site; not what failed, was refused, was a verification page, nor her vault', () => {
  const a = said([{ name: 'web_search' }, { name: 'browser_open', url: 'https://bit.ly/oro' }])
  const b = said([{ name: 'browser_open', url: 'https://www.kitco.com/news' }, { name: 'web_fetch', url: 'https://reuters.com/x' }, { name: 'web_fetch', url: 'https://bloomberg.com/y' }])
  const c = said([{ name: 'browser_open', url: 'https://pass.proton.me/u/0' }, { name: 'browser_open', url: 'https://shop.example/' }, { name: 'browser_open', url: 'https://refused.example/' }])
  const list = [
    a, result(a, 0, '1. resultado'), result(a, 1, page('Gold', 'https://www.kitco.com/charts/gold?session=abc123&utm_source=x')),
    b, result(b, 0, page('News', 'https://www.kitco.com/news')), result(b, 1, '# Mercados\nhttps://www.reuters.com/markets/\n\nTexto'), result(b, 2, 'HTTP 403 al leer https://bloomberg.com/y'),
    c, result(c, 0, page('Proton Pass', 'https://pass.proton.me/u/0')), result(c, 1, `${page('Just a moment', 'https://shop.example/')}\nEs una página de verificación humana de Cloudflare`), result(c, 2, 'Error: No abro esa dirección'),
  ]
  // Each names the step that read it, and its title as that step said it (fuentes-tocar.test.ts).
  assert.deepEqual(sourcesOf(list), [
    { url: 'https://www.kitco.com/charts/gold', site: 'kitco.com', from: list[2]!.id, title: 'Gold' },
    { url: 'https://www.reuters.com/markets/', site: 'reuters.com', from: list[5]!.id, title: 'Mercados' },
  ])
  assert.deepEqual(sourcesOf([]), [])
})

test('a turn that acted (bought, sent, filled) read pages to do it, not to answer: no «Fuentes»; and a mobile page is its site', () => {
  const buy = said([{ name: 'browser_open', url: 'https://www.mercadona.es/' }, { name: 'browser_click' }])
  assert.deepEqual(sourcesOf([buy, result(buy, 0, page('Mercadona', 'https://www.mercadona.es/')), result(buy, 1, 'Ahora en: …')]), [])
  const read = said([{ name: 'browser_open', url: 'https://m.facebook.com/x' }])
  assert.deepEqual(sourcesOf([read, result(read, 0, page('Facebook', 'https://m.facebook.com/x'))]).map((s) => s.site), ['facebook.com'])
  // At most five.
  const many = said(Array.from({ length: 8 }, (_, i) => ({ name: 'browser_open', url: `https://site${i}.example/` })))
  assert.equal(sourcesOf([many, ...many.toolCalls!.map((_, i) => result(many, i, page(`S${i}`, `https://site${i}.example/`)))]).length, 5)
})

test('qualified authentication codes and keys never survive in query strings or hash routes (C100 review)', async () => {
  const { cleanUrl } = await import('../src/components/chat/steps.ts')
  for (const name of ['authorization_code', 'login_code', 'security_code', 'recovery_code', 'encryption_key', 'decryption_key', 'authentication_code', 'mfa_code', 'totp_code', '2fa_code', 'authorizationCode', 'encryptionKey', 'authorizationcode', 'securitycode', 'recoverycode', 'encryptionkey']) {
    assert.equal(cleanUrl(`https://fixture.invalid/?${name}=synthetic-private&q=lamp`), 'https://fixture.invalid/?q=lamp', name)
    assert.equal(cleanUrl(`https://fixture.invalid/#/callback?${name}=synthetic-private`), 'https://fixture.invalid/', `fragment ${name}`)
    assert.equal(cleanUrl(`https://fixture.invalid/#${name}=synthetic-private`), 'https://fixture.invalid/', `bare fragment ${name}`)
  }
  for (const name of ['country_code', 'zip_code', 'language_code', 'promo_code', 'sort_key', 'cache_key', 'searchKey']) {
    assert.equal(cleanUrl(`https://fixture.invalid/?${name}=public`), `https://fixture.invalid/?${name}=public`, name)
    assert.equal(cleanUrl(`https://fixture.invalid/#/search?${name}=public`), `https://fixture.invalid/#/search?${name}=public`, `fragment ${name}`)
  }
})

test('a research turn that only moves around in a page (clicks declared «navegar») keeps its «Fuentes»', () => {
  const look = said([{ name: 'browser_open', url: 'https://www.kitco.com/' }, { name: 'browser_click' }])
  look.toolCalls![1]!.arguments = JSON.stringify({ ref: 'e3', efecto: 'navegar', para_que: 'ver el precio' })
  assert.deepEqual(sourcesOf([look, result(look, 0, page('Kitco', 'https://www.kitco.com/charts')), result(look, 1, 'Ahora en: …')]).map((s) => s.site), ['kitco.com'])
  look.toolCalls![1]!.arguments = JSON.stringify({ ref: 'e9', efecto: 'enviar', para_que: 'comprar' })
  assert.deepEqual(sourcesOf([look, result(look, 0, page('Kitco', 'https://www.kitco.com/charts')), result(look, 1, 'Ahora en: …')]), [])
})

test('a link keeps parameters whose name only contains «key», «code» or «sig», and a hash route; credentials still go', async () => {
  const { cleanUrl } = await import('../src/components/chat/steps.ts')
  assert.equal(cleanUrl('https://tienda.example/buscar?keyword=lampara&page=2'), 'https://tienda.example/buscar?keyword=lampara&page=2')
  assert.equal(cleanUrl('https://t.example/?origin=MAD&postcode=28001&design=3'), 'https://t.example/?origin=MAD&postcode=28001&design=3')
  assert.equal(cleanUrl('https://app.example/#/docs/intro'), 'https://app.example/#/docs/intro')
  assert.equal(cleanUrl('https://app.example/#section'), 'https://app.example/')
  assert.equal(cleanUrl('https://a.example/?q=a&token=1&access_token=2&api_key=3&X-Amz-Signature=4&sig=5&utm_source=x&code=6&session=7'), 'https://a.example/?q=a')
  assert.equal(cleanUrl('https://a.example/#access_token=abc'), 'https://a.example/')
  assert.equal(cleanUrl('https://a.example/#/cb?token=abc'), 'https://a.example/')
  // Credentials named in camelCase or with a prefix of their own go too.
  for (const k of ['clientSecret', 'refreshToken', 'sessionToken', 'accessKey', 'privateKey', 'AWSAccessKeyId', 'X-Goog-Credential', 'X-Goog-Signature', 'pwd', 'otp', 'bearer', 'sessionId', 'authCode'])
    assert.equal(cleanUrl(`https://a.example/f?q=a&${k}=zz`), 'https://a.example/f?q=a', k)
  assert.equal(cleanUrl('https://a.example/#/cb?accessToken=abc'), 'https://a.example/')
  assert.equal(cleanUrl('https://a.example/?token=1#/cb?%E0%A4%A=1'), 'https://a.example/#/cb?%E0%A4%A=1', 'a route that cannot be decoded does not leave the query uncleaned')
  // And names that are not credentials stay, camelCase ones too.
  for (const k of ['keyword', 'postcode', 'design', 'pageSize', 'sortKeyword', 'passengers', 'clientId', 'keyIdea'])
    assert.equal(cleanUrl(`https://a.example/f?${k}=1`), `https://a.example/f?${k}=1`, k)
})

test('searchSources reads a «Fuentes» block and is not cubic on a title padded with spaces and no address', async () => {
  const { searchSources } = await import('../src/components/chat/steps.ts')
  const block = `Respuesta.\nFuentes:\n[1] Oro hoy https://kitco.com/oro\n[2]${' '.repeat(40000)}x undefined\n[3]https://a.example/x\n[4] Otro  \thttps://b.example/y  `
  const t0 = Date.now()
  const out = searchSources(block)
  assert.ok(Date.now() - t0 < 500, 'linear in the padding')
  assert.deepEqual(out, [
    { title: 'Oro hoy', url: 'https://kitco.com/oro' },
    { title: '', url: 'https://a.example/x' },
    { title: 'Otro', url: 'https://b.example/y' },
  ])
})

test('a Reddit thread keeps a distinct button for each archived comment, including replies by the same author', () => {
  const call = said([{ name: 'web_search' }])
  const parent = 'https://www.reddit.com/r/canales/comments/abc123/medicion/'
  const urls = [parent + 'ca1/', parent + 'ca2/']
  const from = result(call, 0, '- Medición — ' + parent)
  const receipt = { ...from, sourceComments: urls.map(url => ({ url, author: 'orilla' })) }
  const shown = sourcesOf([call, receipt])
  assert.deepEqual(shown.map(s => s.url), [urls[0], parent, urls[1]])
  assert.deepEqual(shown.filter(s => s.section).map(s => s.section), ['u/orilla · ca1', 'u/orilla · ca2'])
  assert.ok(shown.every(s => s.from === receipt.id))
})
