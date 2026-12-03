import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { OfficialDocs } from '../src/tools/official-docs.ts'
import { pythonInventory, mdnInventory, pythonSymbols, mdnSymbols } from '../src/tools/official-symbols.ts'
import type { safeFetch } from '../src/tools/netguard.ts'

const header = '# Sphinx inventory version 2\n# Project: Python\n# Version: 3.15\n# The remainder of this file is compressed using zlib.\n'
const inventory = (lines: string) => Buffer.concat([Buffer.from(header), deflateSync(lines)])
const py = inventory([
  'asyncio py:module 0 library/asyncio.html#module-$ -',
  'asyncio.TaskGroup py:class 1 library/asyncio-task.html#$ -',
  'asyncio.Future.exception py:method 1 library/asyncio-future.html#$ -',
  'pathlib.Path.glob py:method 1 library/pathlib.html#$ -',
  'email.message.EmailMessage.add_header py:method 1 library/email.message.html#$ -',
  'tempfile.TemporaryDirectory py:class 1 library/tempfile.html#$ -',
].join('\n'))
const mdnRows = [
  {title: 'AbortController', url:'/en-US/docs/Web/API/AbortController'},
  {title: 'AbortController: abort() method', url:'/en-US/docs/Web/API/AbortController/abort'},
  {title: 'AbortController: AbortController() constructor', url:'/en-US/docs/Web/API/AbortController/AbortController'},
  {title: 'AbortSignal: reason property', url:'/en-US/docs/Web/API/AbortSignal/reason'},
  {title: 'TextDecoder: decode() method', url:'/en-US/docs/Web/API/TextDecoder/decode'},
  {title: 'Promise.allSettled()', url:'/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled'},
]
const json = Buffer.from(JSON.stringify(mdnRows))
const open = () => true
const signal = () => AbortSignal.timeout(2_000)
function source() {
  const requests: string[] = []
  const fetcher: typeof safeFetch = async (url, init, limit) => {
    requests.push(url)
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.body, undefined)
    assert.equal(new Headers(init?.headers).has('Authorization'), false)
    const binary = url === pythonInventory
    const buffer = binary ? py : json
    assert.ok(buffer.length < limit!)
    assert.ok(limit! <= 2_000_000)
    assert.ok(binary || url === mdnInventory)
    return {url, res:new Response(null,{headers:{'content-type':binary ? 'application/octet-stream' : 'application/json'}}), body:buffer.toString('utf8'), bytes:buffer}
  }
  return {docs:new OfficialDocs(fetcher),requests}
}

test('search matches public symbols and their precise members without sending query text, mixing owners or double-fetching an index', async () => {
  const {docs,requests} = source()
  const [python, javascript] = await Promise.all([
    docs.search('Python asyncio TaskGroup exception cancels remaining tasks', open, [], signal()),
    docs.search('JavaScript AbortController abort reason AbortError', open, [], signal()),
  ])
  assert.deepEqual(python.map(h=>h.url), ['https://docs.python.org/3/library/asyncio-task.html#asyncio.TaskGroup'])
  assert.equal(javascript[0]?.url, 'https://developer.mozilla.org/en-US/docs/Web/API/AbortController/abort')
  assert.ok(javascript.every(h => !h.url.includes('AbortSignal') && !h.title.includes('constructor')))
  const heldOut = [
    ['Python pathlib.Path.glob archivos', 'https://docs.python.org/3/library/pathlib.html#pathlib.Path.glob'],
    ['Python email.message.EmailMessage.add_header RFC', 'https://docs.python.org/3/library/email.message.html#email.message.EmailMessage.add_header'],
    ['Python tempfile TemporaryDirectory private-marker', 'https://docs.python.org/3/library/tempfile.html#tempfile.TemporaryDirectory'],
    ['JavaScript Promise.allSettled errores', 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled'],
    ['TextDecoder.decode flujo site:developer.mozilla.org', 'https://developer.mozilla.org/en-US/docs/Web/API/TextDecoder/decode'],
  ]
  for (const [q,url] of heldOut) assert.equal((await docs.search(q!,open,[],signal(),'es'))[0]?.url, url)
  assert.deepEqual(requests.sort(), [pythonInventory,mdnInventory].sort())
})

test('address and edition restrictions, unrelated contexts and homonyms do not trigger a static catalog lookup', async () => {
  const {docs,requests} = source()
  for (const q of ['Python 3.12 asyncio TaskGroup','JavaScript ES2017 Promise.allSettled','Python and snake habitat','JavaScript coffee mug',
    'MDN Promise.allSettled -site:developer.mozilla.org','Python asyncio TaskGroup site:unrelated.example','Reason for a class cancellation']) {
    assert.deepEqual(await docs.search(q,open,[],signal()),[])
  }
  assert.deepEqual(await docs.search('MDN TextDecoder.decode',()=>false,[],signal()),[])
  assert.deepEqual(requests, [])
  assert.deepEqual(await docs.search('JavaScript reasons for a late flight',open,[],signal()),[])
  assert.deepEqual(await docs.search('MDN TextDecoder.decode',u=>!u.endsWith('/decode'),[],signal()),[])
  assert.deepEqual(requests,[mdnInventory])
})

test('Sphinx inventory requires its version, project and documented identifier, with bounded decompression and validated destinations', () => {
  assert.throws(()=>pythonSymbols(Buffer.from('not an inventory')))
  assert.throws(()=>pythonSymbols(Buffer.concat([Buffer.from(header),deflateSync('x'.repeat(3_000_001))])))
  const bad = ['https://elsewhere.example/library/f.html#$', '//elsewhere.example/library/f.html#$', '../library/f.html#$',
    'library/../../elsewhere.html#$', 'library/f.html?q=anything#$', 'library/f.html#someOtherSymbol']
  assert.deepEqual(pythonSymbols(inventory(bad.map(loc=>'example py:class 1 '+loc+' -').join('\n'))), [])
})

test('MDN accepts identifiers present in the title and its locale and reference paths, not unrelated redirects or external links', () => {
  const url = '/en-US/docs/Web/API/Example/doWork'
  const bad = ['https://another.example'+url, url+'?x=y', url.replace('/API/','/News/'), url.replace('en-US','en-GB'),
    url.replace('Example','..'), url+'#redirect', url.replace('doWork','otherMethod')]
  assert.deepEqual(mdnSymbols(JSON.stringify(bad.map(url=>({title:'Example: doWork() method',url})))), [])
  assert.throws(()=>mdnSymbols(JSON.stringify({results:mdnRows})),SyntaxError)
})

test('if the symbols endpoint is down Python retains the verified library manual, within the caller scope', async () => {
  const urls: string[] = []
  const docs = new OfficialDocs(async url=>{
    urls.push(url)
    const body = '<body><a href="abc.html">ABC</a></body>'
    return {url,body,bytes:Buffer.from(body),res:new Response(null,{status:url===pythonInventory?503:200,headers:{'content-type':'text/html'}})}
  })
  assert.equal((await docs.search('Python abc',open,[],signal()))[0]?.url,'https://docs.python.org/3/library/abc.html')
  assert.deepEqual(urls,[pythonInventory,'https://docs.python.org/3/library/index.html'])
})
