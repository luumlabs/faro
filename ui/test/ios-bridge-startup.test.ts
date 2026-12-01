import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const swift = readFileSync(new URL('../../mobile/ios/App/App/AppDelegate.swift', import.meta.url), 'utf8')
const start = swift.indexOf('override open func webView(with frame:')
const template = swift.slice(start).match(/let script = """\n([\s\S]*?)\n\s*"""/)?.[1]
assert.ok(template, 'Expected the native document-start bridge configuration')
const bridge = readFileSync(new URL('../../node_modules/@capacitor/ios/Capacitor/Capacitor/assets/native-bridge.js', import.meta.url), 'utf8')
const requests = [...bridge.matchAll(/const payload = \{\s*type: '(CapacitorCookies\.isEnabled|CapacitorHttp)',\s*\};\s*const \w+ = prompt\(JSON\.stringify\(payload\)\)/g)].map(m => JSON.stringify({ type: m[1] }))
assert.equal(new Set(requests).size, 2, 'Recheck the iOS fixture when Capacitor changes its startup protocol')

function openPage(protocol = 'capacitor:', hostname = 'localhost') {
  const calls: string[][] = []
  const original = (...args: string[]) => { calls.push(args); return 'system response' }
  const window = { prompt: original }
  let loaded = () => {}
  const document = { addEventListener: (_name: string, cb: () => void) => { loaded = cb } }
  const marks: string[] = []
  runInNewContext(template!.replaceAll('\\(bootCookies)', 'true').replaceAll('\\(bootHTTP)', 'false'), {
    window, document, performance: { mark: (name: string) => marks.push(name) }, location: { protocol, hostname },
  })
  return { window, original, calls, marks, load: () => loaded() }
}

test('both native bridge flags use their individual values and restore the original prompt', () => {
  const page = openPage()
  for (const request of requests) {
    const expected = JSON.parse(request).type === 'CapacitorHttp' ? 'false' : 'true'
    assert.equal(page.window.prompt(request), expected)
  }
  assert.deepEqual(page.calls, [])
  assert.deepEqual(page.marks, ['faro.bridge.config', 'faro.bridge.config'])
  assert.equal(page.window.prompt, page.original)
})

test('other dialogs are forwarded with their arguments and other origins keep their own prompt', () => {
  const page = openPage()
  assert.equal(page.window.prompt('A question', 'An answer'), 'system response')
  assert.equal(page.window.prompt('{"type":"CapacitorCookies.get"}'), 'system response')
  assert.deepEqual(page.calls, [['A question', 'An answer'], ['{"type":"CapacitorCookies.get"}']])
  assert.deepEqual(page.marks, [])
  page.load()
  assert.equal(page.window.prompt, page.original)
  for (const [scheme, host] of [['https:', 'localhost'], ['capacitor:', 'another.example']]) {
    const other = openPage(scheme, host)
    assert.equal(other.window.prompt, other.original)
  }
})
