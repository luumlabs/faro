import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OfficialDocs } from '../src/tools/official-docs.ts'
import { readSwiftChapter, swiftBookIndex, swiftChapters, swiftRenderUrl } from '../src/tools/swift-docc.ts'
import type { safeFetch } from '../src/tools/netguard.ts'

const base = 'https://docs.swift.org/swift-book'
const modulePath = '/documentation/the-swift-programming-language'
const names = { concurrency:'Concurrency', generics:'Generics', protocols:'Protocols', types:'Types', opaquetypes:'Opaque and Boxed Protocol Types', aboutswift:'About Swift' }
type Chapter = keyof typeof names
const page = (c: Chapter) => base + modulePath + '/' + c
const dataURL = (c: Chapter) => base + '/data' + modulePath + '/' + c + '.json'
const index = {
  includedArchiveIdentifiers:['org.swift.tspl'],
  interfaceLanguages:{swift:[{path:modulePath, type:'module', title:'The Swift Programming Language (6.4 beta)',
    children:[...Object.entries(names).map(([key,title]) => ({path:modulePath+'/'+key,title,type:'article'})),
      {path:'https://other.example/actors',title:'Actors',type:'article'},
      {path:modulePath+'/../../escape',title:'Actor isolation',type:'article'}]}]},
}
const isolated = 'An actor isolates the mutable state it owns. Other tasks wait until the isolated operation has finished before updating that same actor.'
const associated = 'A protocol can name an associated type as a placeholder. A type conforming to that protocol supplies the concrete type its methods accept.'
const broad = 'The library uses distinct types and protocols to explain a programming interface. This paragraph belongs to the introductory section of the tutorial.'
const sections: Record<Chapter,[string,string,string][]> = {
  concurrency:[['Starting Tasks','Starting-Tasks',broad],['Isolation','Isolation',isolated],['Actors','Actors',isolated]],
  generics:[['Generic Parameters','Generic-Parameters',broad],['Associated Types','Associated-Types',associated]],
  protocols:[['Protocol Syntax','Protocol-Syntax',broad]], types:[['Type Syntax','Type-Syntax',broad]],
  opaquetypes:[['Boxed Protocol Types','Boxed-Protocol-Types',broad]], aboutswift:[['Overview','Overview',broad]],
}
const node = (c: Chapter) => ({
  identifier:{interfaceLanguage:'swift',url:'doc://org.swift.tspl'+modulePath+'/'+c},
  metadata:{title:names[c]}, kind:'article',
  primaryContentSections:[{kind:'content',content:sections[c].flatMap(([text,anchor,line]) => [
    {type:'heading',text,anchor},{type:'paragraph',inlineContent:[{type:'text',text:line}]},
  ])}],references:{unrelated:{title:'irrelevant text not in the article'},external:{url:'https://other.example/tracking'}},
})
const response = (url:string, value:unknown) => {
  const body = JSON.stringify(value)
  return {url,body,bytes:Buffer.from(body),res:Response.json(value)}
}
function fixture() {
  const calls: string[] = []
  const fetchPage: typeof safeFetch = async (url, options) => {
    calls.push(url)
    assert.equal(options?.redirect,'error')
    assert.equal(options?.body,undefined)
    assert.equal(new Headers(options?.headers).get('authorization'),null)
    if (url === swiftBookIndex) return response(url,index)
    const chapter = (Object.keys(names) as Chapter[]).find(c => dataURL(c) === url)
    assert.ok(chapter)
    return response(url,node(chapter))
  }
  return {docs:new OfficialDocs(fetchPage),fetchPage,calls}
}
const allowed = () => true
const signal = () => new AbortController().signal

test('Swift actor isolation is indexed from the published archive and its body is actually read in English and Spanish',async () => {
  const f = fixture()
  for (const [query,lang] of [['Swift actors isolation documentation','en'],['Swift aislamiento de actores','es']] as const) {
    const hits = await f.docs.search(query,allowed,[],signal(),lang)
    assert.equal(hits[0]?.url,page('concurrency'))
    assert.match(hits[0]!.snippet,/6.4 beta/)
    assert.equal(hits.some(h => h.url.includes('aboutswift')),false)
    const read = await readSwiftChapter(hits[0]!.url,query,280,allowed,signal(),f.fetchPage)
    assert.equal(read?.excerpt,isolated)
    assert.equal(read?.url,page('concurrency')+'#Isolation')
  }
  assert.equal(f.calls.filter(url => url===swiftBookIndex).length,1)
  assert.deepEqual(new Set(f.calls),new Set([swiftBookIndex,dataURL('concurrency')]))
})

test('compound questions use published section headings to discriminate between closely related chapters',async () => {
  const f=fixture()
  for (const query of ['Swift generics associated types in protocols','Swift protocolo y tipos asociados documentación']) {
    const hits=await f.docs.search(query,allowed,[],signal())
    assert.equal(hits[0]?.url,page('generics')+'#Associated-Types')
    assert.equal((await readSwiftChapter(hits[0]!.url,query,250,allowed,signal(),f.fetchPage))?.excerpt,associated)
  }
  assert.ok(new Set(f.calls).size <= 4, 'one fixed index and at most three same-archive chapter URLs')
  assert.ok(f.calls.every(u => new URL(u).hostname==='docs.swift.org' && !u.includes('?')))
})

test('a species name makes no index request, while bird examples still work in Swift programming questions', async () => {
  const f = fixture()
  for (const topic of ['Swift parrot nesting habitat conservation documentation', 'Hábitat de los loros swift']) {
    assert.deepEqual(await f.docs.search(topic, allowed, [], signal()), [])
  }
  assert.deepEqual(f.calls, [])
  for (const topic of ['Swift protocols using a bird as an example', 'Model a swift parrot with protocols in Swift']) {
    const hits = await f.docs.search(topic, allowed, [], signal())
    assert.equal(hits[0]?.url, page('protocols'))
  }
})

test('scope, homonyms, editions, unrelated paths, redirects and documents without readable prose',async () => {
  const f = fixture()
  for (const q of ['Taylor Swift tour dates','película con Taylor Swift','Swift 5 actores','Swift v6 protocols','Swift 5.9 protocols','Swift protocols 2020','r/music Swift concerts'])
    assert.deepEqual(await f.docs.search(q,allowed,[],signal()),[])
  assert.deepEqual(await f.docs.search('Swift actors isolation documentation',allowed,['other.example'],signal()),[])
  assert.deepEqual(await f.docs.search('Swift actors isolation documentation',u => !u.includes('docs.swift.org'),[],signal()),[])
  assert.equal(f.calls.length,0)
  assert.deepEqual(await f.docs.search('Swift stable generics documentation',allowed,[],signal()),[])
  assert.deepEqual(await f.docs.search('canciones de Swift',allowed,[],signal(),'es'),[])
  assert.equal(swiftChapters(JSON.stringify(index)).length,Object.keys(names).length)
  assert.deepEqual(swiftChapters(JSON.stringify({...index,includedArchiveIdentifiers:['other']})),[])
  const href=page('concurrency')
  for (const url of [href,href+'/',href+'/#Actors',href+'#Actors']) assert.equal(swiftRenderUrl(url),dataURL('concurrency'))
  assert.equal(swiftRenderUrl(href.replace('/swift-book/','/latest/')+'/#Actors'),dataURL('concurrency').replace('/swift-book/','/latest/'))
  for (const url of [href+'?version=5',href+'#other/source',href.replace('docs.swift.org','other.example'),href+'/../protocols',href.replace(modulePath,'/documentation/swift')]) assert.equal(swiftRenderUrl(url),undefined)
  assert.equal((await readSwiftChapter(href+'/#Actors','Swift actor isolation',280,allowed,signal(),f.fetchPage))?.url,href+'#Actors')
  assert.equal(await readSwiftChapter(href+'/#No-Such-Heading','actor',280,allowed,signal(),f.fetchPage),undefined)
  assert.equal(await readSwiftChapter(href,'Swift concurrency photovoltaic',280,allowed,signal(),f.fetchPage),undefined)
  assert.equal(await readSwiftChapter(href+'/#Actors','solar panels',280,allowed,signal(),f.fetchPage),undefined)
  assert.equal(await readSwiftChapter(href,'photovoltaic cells',280,allowed,signal(),f.fetchPage),undefined)
  assert.equal(await readSwiftChapter(href,'actor',280,u=>u===href,signal(),async()=>{throw Error('disallowed fetch')}),undefined)
  for (const bad of [
    response('https://elsewhere.example/chapter',node('concurrency')),
    response(dataURL('concurrency'),node('generics')),
    response(dataURL('concurrency'),{...node('concurrency'),primaryContentSections:[],abstract:[{type:'text',text:isolated}]}),
  ]) assert.equal(await readSwiftChapter(href,'actor',280,allowed,signal(),async()=>bad),undefined)
})

test('cancelled document or index lookups do not enter the results',async () => {
  const c = new AbortController()
  c.abort()
  const f = fixture()
  await assert.rejects(f.docs.search('Swift generics',allowed,[],c.signal),{name:'AbortError'})
  await assert.rejects(readSwiftChapter(page('concurrency'),'actor',300,allowed,c.signal,f.fetchPage),{name:'AbortError'})
  assert.deepEqual(f.calls,[])
  const inFlight = new AbortController()
  await assert.rejects(readSwiftChapter(page('concurrency'),'actor',300,allowed,inFlight.signal,async (url) => {
    inFlight.abort()
    return response(url,node('concurrency'))
  }),{name:'AbortError'})
})
