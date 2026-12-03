import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appleGuideEdition, appleGuidePage, matchesAppleGuideEdition, OfficialDocs } from '../src/tools/official-docs.ts'
import type { safeFetch } from '../src/tools/netguard.ts'

const pass = () => true
const active = () => AbortSignal.timeout(5000)
function response(url: string, body: string, status = 200) {
  return { res: new Response(null,{ status,headers:{'content-type':'text/html'} }), body, bytes:Buffer.from(body), url }
}
const gitIndex = '<body><a href="/docs/git-bisect">bisect</a><a href="/docs/git-worktree">worktree</a></body>'

test('verified links only, distinct canonical documents, bounded fixed request and no phrase sent to its publisher',async () => {
  const calls: string[] = []
  const read: typeof safeFetch = async (url,opts,size) => {
    calls.push(url)
    assert.equal(opts?.redirect,'error')
    assert.equal(new Headers(opts?.headers).has('authorization'),false)
    assert.equal(opts?.body,undefined)
    assert.ok(size! <= 1_100_000)
    return response(url,`<body>
      <script><a href="/docs/git-false">worktree</a></script>
      <a data-href="/docs/git-ghost">worktree</a><a title='href="/docs/git-imaginary"'>worktree</a>
      <p>worktree (https://git-scm.com/docs/git-fabricated)</p>
      <a href="http://127.0.0.1/docs/git-leak">worktree</a><a href="https://elsewhere.example/docs/git-bad">worktree</a>
      <a href="/docs/git-unsafe?contact=please">worktree</a><a href="/newsletter">worktree</a>
      <a href="/docs/git-worktree#overview">worktree</a><a href="/docs/git-worktree#other">worktree</a>
      <a href="/docs/git-bisect">bisect</a></body>`)
  }
  const source = new OfficialDocs(read)
  const hits = await source.search('How do I use Git worktree for a private collection?',pass,[],active())
  assert.deepEqual(hits.map(h=>h.url),['https://git-scm.com/docs/git-worktree#overview'])
  assert.deepEqual(hits.map(h=>h.source),['official-docs:git'])
  assert.deepEqual(calls,['https://git-scm.com/docs'])
  for (const q of ['Git recipes for carrots','Git documentation','Python 3.11 pathlib','Git 2.4 worktree','Python versión 3.8 pathlib','Python version 3.8 pathlib','r/git worktree','Git bisect site:elsewhere.example','Git bisect -site:git-scm.com']) {
    assert.deepEqual(await source.search(q,pass,[],active()),[])
  }
  assert.deepEqual(calls,['https://git-scm.com/docs'])
  assert.deepEqual(await source.search('SQLite checkpoint',()=>false,[],active()),[])
  assert.deepEqual((await source.search('bisect',pass,['git-scm.com'],active())).map(h=>h.url),['https://git-scm.com/docs/git-bisect'])
  assert.equal(calls.length,1)
})

test('Spanish Apple index can support compatibility only when its own label names the subject and compatibility',async () => {
  const calls: string[] = []
  const source = new OfficialDocs(async (url) => {
    calls.push(url)
    const path = '/es-es/guide/ipad/'
    return response(url,`<body><a href="${path}ipads001/27/ipados/27">Modelos de iPad compatibles con iPadOS</a>
      <a href="${path}ipads002/27/ipados/27">Enlazar y cargar el Apple Pencil Pro</a>
      <a href="${path}ipads003/27/ipados/27">Compatibilidad del Apple Pencil</a></body>`)
  })
  const hits=await source.search('Apple Pencil Pro modelos compatibles',pass,[],active(),'es')
  assert.deepEqual(hits.map(h=>h.url),['https://support.apple.com/es-es/guide/ipad/ipads003/27/ipados/27'])
  assert.deepEqual(calls,['https://support.apple.com/es-es/guide/ipad/toc/ipados'])
  assert.deepEqual(await source.search('Safari wildlife in Kenya',()=>false,[],active(),'es'),[])
})

test('parallel callers share one index; cancellation is local and an expired index cannot answer during an outage',async () => {
  let n=0, now=1
  let unblock!:()=>void
  const ready=new Promise<void>(r=>{unblock=r})
  let worker: AbortSignal | null = null
  const source = new OfficialDocs(async (url,init) => {
    n++
    worker=init!.signal!
    await ready
    return response(url,gitIndex,n===1?200:503)
  },()=>now)
  const caller=new AbortController()
  const a=source.search('Git worktree',pass,[],caller.signal)
  const b=source.search('Git bisect',pass,[],active())
  caller.abort()
  await assert.rejects(a,{name:'AbortError'})
  assert.ok(worker && !(worker as AbortSignal).aborted)
  unblock()
  assert.equal((await b)[0]?.title,'Git · bisect')
  assert.equal((await source.search('git worktree',pass,[],active()))[0]?.title,'Git · worktree')
  assert.equal(n,1)
  now += 3_600_001
  await assert.rejects(source.search('git worktree',pass,[],active()),/HTTP 503/)
  assert.equal(n,2)
})

test('cancellation bounds a stuck lookup, does not fill the cache late, and a partial, moved or malformed index cannot supply evidence',async () => {
  let finish!:()=>void
  const pending = new Promise<void>(r=>{finish=r})
  let calls=0
  const source = new OfficialDocs(async url => {
    calls++
    if (calls===1) await pending
    return response(url,gitIndex)
  })
  const ctl=new AbortController()
  const search=source.search('git worktree',pass,[],ctl.signal)
  ctl.abort()
  await assert.rejects(search,{name:'AbortError'})
  finish()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await source.search('git worktree',pass,[],active())).length,1)
  assert.equal(calls,2)
  for (const invalid of [
    (u:string) => response(u,'<body>Temporary sign-in page</body>'),
    (u:string) => response('https://example.org/',gitIndex),
    (u:string) => ({...response(u,gitIndex),bytes:Buffer.alloc(800000)}),
    (u:string) => ({...response(u,gitIndex),res:new Response(null,{headers:{'content-type':'application/json'}})}),
  ]) {
    const bad = new OfficialDocs(async u=>invalid(u))
    await assert.rejects(bad.search('git bisect',pass,[],active()),SyntaxError)
  }
})

test('Compose directories and Spanish plural terms lead to a real manual page', async () => {
  const calls: string[] = []
  const source = new OfficialDocs(async url => {
    calls.push(url)
    return response(url, '<body><nav><a href=/compose/how-tos/profiles/>Use service profiles</a><a href="/desktop/setup/profiles/">Profiles</a></nav><footer><a href="/compose/how-tos/old-profiles/">Service profiles</a></footer></body>')
  })
  const hits = await source.search('Docker Compose perfiles servicios documentación', pass, [], active(), 'es')
  assert.deepEqual(hits.map(hit => hit.url), ['https://docs.docker.com/compose/how-tos/profiles/'])
  assert.deepEqual(await source.search('Docker Compose 1.25 profiles', pass, [], active()), [])
  assert.deepEqual(calls, ['https://docs.docker.com/compose/'])
})

test('WCAG documents follow the requested edition and the domain and never silently substitute a different edition', async () => {
  const calls: string[] = []
  const source = new OfficialDocs(async url => {
    calls.push(url)
    return response(url, '<body><a href="focus-visible">2.4.7 Focus Visible</a><a href="/WAI/WCAG22/Understanding/focus-appearance">2.4.13 Focus Appearance</a></body>')
  })
  const chapter = 'https://www.w3.org/WAI/WCAG22/Understanding/focus-appearance'
  assert.equal((await source.search('WCAG 2.2 focus appearance W3C', pass, [], active()))[0]?.url, chapter)
  assert.equal((await source.search('WCAG apariencia del foco', pass, [], active(), 'es'))[0]?.url, chapter)
  assert.equal((await source.search('WCAG 2.1 focus visible', pass, [], active()))[0]?.url, 'https://www.w3.org/WAI/WCAG21/Understanding/focus-visible')
  for (const label of ['criterion', 'criterio de conformidad', 'SC']) {
    assert.equal((await source.search('WCAG 2.2 ' + label + ' 2.4.13 focus appearance', pass, [], active()))[0]?.url, chapter)
  }
  assert.equal((await source.search('WCAG 2.1 SC 2.4.7', pass, [], active()))[0]?.url, 'https://www.w3.org/WAI/WCAG21/Understanding/focus-visible')
  assert.deepEqual(await source.search('WCAG 2.1 SC 2.4.13 focus appearance', pass, [], active()), [])
  for (const query of ['WCAG 2.0 focus appearance', 'WCAG 2.2.1 focus appearance', 'WCAG 3 focus appearance', 'WCAG 2.1 and 2.2 focus changes', 'WCAG 2.2 focus 2017', 'WCAG 2.2 focus site:example.org']) {
    assert.deepEqual(await source.search(query, pass, [], active()), [])
  }
  assert.deepEqual(calls, ['https://www.w3.org/WAI/WCAG22/Understanding/', 'https://www.w3.org/WAI/WCAG21/Understanding/'])
})

test('the iPad multitasking index distinguishes simultaneous windows from picture in picture', async () => {
  const source = new OfficialDocs(async url => {
    return response(url, '<body><a href="/es-es/guide/ipad/ipad001/27/ipados/27">Trabajar con varias ventanas al mismo tiempo</a><a href="/es-es/guide/ipad/ipad002/27/ipados/27">Multitarea con Imagen dentro de imagen</a></body>')
  })
  const hits = await source.search('iPad cómo usar dos apps con multitarea', pass, [], active(), 'es')
  assert.deepEqual(hits.map(row => row.url), ['https://support.apple.com/es-es/guide/ipad/ipad001/27/ipados/27'])
})

test('Apple selects only a published edition of the same language, book and operating system', async () => {
  const home='https://support.apple.com/es-es/guide/ipad/welcome/ipados'
  const old='https://support.apple.com/es-es/guide/ipad/welcome/18.0/ipados/18.0'
  const chapter='https://support.apple.com/es-es/guide/ipad/ipadarticle/18.0/ipados/18.0'
  const unrelated='https://support.apple.com/es-es/guide/ipad/ipadother/27/ipados/27'
  const get = (url:string)=> {
    return url===home ? `<main><a href="${unrelated}">Dos apps en ventanas</a>
      <option data-direct-url="${old.replace('18.0','17.0')}">Otra</option>
      <select id="version-dropdown">
        <option data-direct-url="https://example.org/guide/ipad/welcome/18/ipados/18">No</option>
        <option data-direct-url="${old.replace('/es-es/','/')}">English</option>
        <option data-direct-url="${old.replace('/welcome/','/article/')}">Artículo</option>
        <option data-direct-url="${old.replace('ipados/18.0','ipados/18.0?tracking=hello')}">Consulta</option>
        <option data-direct-url="${old}">iPadOS 18</option>
      </select></main>` : `<main><a href="${chapter}">Abrir dos apps en Split View</a>
       <a href="${chapter.replace('/es-es/','/')}">Abrir dos apps en Split View</a>
       <a href="${unrelated}">Dos apps en ventanas</a></main>`
  }
  const calls:string[]=[]
  const docs = new OfficialDocs(async url=>{calls.push(url);return response(url,get(url))})
  const q='iPadOS versión 18 cómo abrir dos apps en Split View ejemplo privado'
  assert.deepEqual((await docs.search(q,pass,[],active(),'es')).map(h=>h.url),[chapter])
  assert.deepEqual((await docs.search(q.replace('iPadOS versión 18','iPadOS18'),pass,[],active(),'es')).map(h=>h.url),[chapter])
  assert.deepEqual(await docs.search(q+' -site:support.apple.com',pass,[],active(),'es'),[])
  assert.deepEqual(await docs.search(q,url=>url!==old,[],active(),'es'),[])
  assert.deepEqual(await docs.search(q.replace('versión 18','17'),pass,[],active(),'es'),[])
  assert.deepEqual(await docs.search(q.replace('versión 18','18.2'),pass,[],active(),'es'),[])
  assert.deepEqual((await docs.search(q,pass,[],active(),'es')).map(h=>h.url),[chapter])
  assert.deepEqual(calls,[home,old])
})

test('a Safari edition and macOS select separate components, and a normal index keeps the exact URL Apple supplied', async () => {
  const base='https://support.apple.com/guide/safari/'
  const path='clear-history-test123'
  const calls:string[]=[]
  const docs=new OfficialDocs(async url=>{
    calls.push(url)
    const actual=base+path+'/27.0/mac/27'
    if(url.endsWith('/toc/mac')) return response(url,`<a href="${actual}">Clear browsing history</a><a href="${base}other-test456/mac">Pin websites</a>`)
    if(url.endsWith('welcome/mac')) return response(url,`<select id="version-dropdown"><option data-direct-url="${base}welcome/18.0/mac/13.0">macOS 13</option></select><a href="${actual}">Clear browsing history</a>`)
    return response(url,`<a href="${base+path}/18/mac/13">Clear browsing history</a><a href="${actual}">Clear browsing history</a>`)
  })
  const search=async(q:string)=>(await docs.search(q,pass,[],active())).map(h=>h.url)
  assert.deepEqual(await search('Safari clear browsing history'),[base+path+'/27.0/mac/27'])
  assert.deepEqual(await search('Safari pin websites'),[base+'other-test456/mac'])
  assert.deepEqual(await search('Safari 18 clear browsing history on macOS 13'),[base+path+'/18/mac/13'])
  assert.deepEqual(await search('Safari 18 clear browsing history on macOS 15'),[])
  assert.deepEqual(await search('Safari 18 and 19 clear browsing history'),[])
  assert.deepEqual(calls,[base+'toc/mac',base+'welcome/mac',base+'welcome/18.0/mac/13.0'])
  assert.ok(matchesAppleGuideEdition(base+path+'/18.0/mac/13.0',appleGuideEdition('Safari 18 history')!))
  assert.equal(matchesAppleGuideEdition(base+path+'/mac',appleGuideEdition('Safari 18 history')!),false)
  for (const q of ['iPadOS18 Split View','iPad OS (18) Split View','iPadOS versión 18.0 Split View']) {
    const requested = appleGuideEdition(q)
    assert.ok(requested)
    assert.ok(matchesAppleGuideEdition('https://support.apple.com/guide/ipad/chap1/18.0/ipados/18',requested))
  }
})


test('Safari in iPadOS uses the language-specific iPad manual; app and platform edition conflicts stay empty', async () => {
  const calls: string[] = []
  const docs = new OfficialDocs(async url => {
    calls.push(url)
    const prefix = url.includes('/es-es/') ? '/es-es' : ''
    const title = prefix ? 'Borrar la caché y las cookies' : 'Clear your cache and cookies'
    const unrelated = prefix ? 'Borrar el historial de ubicaciones' : 'Clear location history'
    const path = prefix + '/guide/ipad/history-ipad123/18.0/ipados/18'
    const other = (prefix ? '/es-mx' : '/en-ie') + '/guide/ipad/foreign-ipad456/18.0/ipados/18'
    if (url.endsWith('/welcome/ipados')) return response(url,
      `<select id="version-dropdown"><option data-direct-url="${prefix || '/en-ie'}/guide/ipad/welcome/18/ipados/18?token=denied">Other</option>
      <option data-direct-url="${prefix}/guide/ipad/welcome/18/ipados/18?utm_source=fixture">For iPadOS 18</option></select>`)
    return response(url,`<a href="${prefix}/guide/ipad/places-ipad999/18.0/ipados/18">${unrelated}</a>
      <button aria-controls="safari-node"><span>Safari</span></button><ul id="safari-node"><li><a href="${other}">${title}</a></li>
      <li><a href="${prefix}/guide/ipad/hidden-ipad567/18.0/ipados/18">Hide distractions when browsing</a></li>
      <li><a href="${path}/?utm_medium=fixture">${title}</a></li></ul>
      <ul><li><a href="${prefix}/guide/ipad/other-ipad777/18.0/ipados/18">${unrelated}</a></li></ul>`)
  })
  for (const [lang, text] of [['en','Clear Safari browsing history on iPadOS 18'],['es','Borrar el historial de navegación de Safari en iPadOS 18']] as const) {
    assert.deepEqual(appleGuideEdition(text),{guide:'ipad',platform:'18'})
    const prefix = 'https://support.apple.com' + (lang==='es' ? '/es-es' : '')
    const hits=await docs.search(text,pass,[],active(),lang)
    assert.deepEqual(hits.map(h=>h.url),[prefix+'/guide/ipad/history-ipad123/18.0/ipados/18/'])
  }
  assert.ok(calls.every(url => !url.includes('?') && !url.includes('es-mx') && !url.includes('en-ie')))
  const count = calls.length
  for (const text of ['Safari 18 / iPadOS 18 history','Safari para Mac y iPadOS 18 historial','Safari history in iPadOS 17 and iPadOS 18']) {
    assert.equal(appleGuideEdition(text)?.ambiguous,true)
    assert.deepEqual(await docs.search(text,pass,[],active()),[])
  }
  assert.equal(calls.length,count)
})

test('Apple route identity preserves regional locale and edition through slash and campaign variants', () => {
  const path='/guide/safari/history-sfri123/18.0/mac/13.0'
  const origin='https://support.apple.com'
  const neutral=appleGuidePage(origin+path)
  assert.ok(neutral)
  assert.equal(neutral.locale,'en-us')
  assert.deepEqual(appleGuidePage(origin+'/en-us'+path+'/?utm_source=test#history'),neutral)
  assert.deepEqual(appleGuidePage(origin+'/es-mx'+path+'/?utm_campaign=test'),{...neutral,lang:'es',locale:'es-mx'})
  assert.deepEqual(appleGuidePage(origin+'/en-ie'+path),{...neutral,locale:'en-ie'})
  for (const suffix of ['?ref=unmapped','?utm_source=ok&version=27','?locale=es-es','?token=private','?utm=unknown']) {
    assert.equal(appleGuidePage(origin+path+suffix),undefined)
  }
})

test('unversioned Safari respects whether iPad, Mac, or both platforms were named',async () => {
  const calls:string[]=[]
  const docs = new OfficialDocs(async url=>{
    calls.push(url)
    const ipad=url.includes('/ipad/')
    const href=ipad ? '/guide/ipad/cookies-ipad999/27/ipados/27' : '/guide/safari/clear-sfri999/27/mac/27'
    return response(url,`<button aria-controls="browser-list">Safari</button><ul id="browser-list"><li><a href="${href}">${ipad ? 'Clear cache and cookies' : 'Clear your browsing history'}</a></li></ul>`)
  })
  const find=async(text:string)=>(await docs.search(text,pass,[],active())).map(h=>new URL(h.url).pathname.split('/')[2])
  assert.deepEqual(await find('Clear Safari browsing history on iPad'),['ipad'])
  assert.deepEqual(calls,['https://support.apple.com/guide/ipad/toc/ipados'])
  assert.deepEqual(await find('Clear Safari browsing history on Mac'),['safari'])
  assert.deepEqual(await find('Clear Safari browsing history on Mac and iPad'),['ipad','safari'])
})
