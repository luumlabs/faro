import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import en from '../src/i18n/en/platform.ts'
import es from '../src/i18n/es/platform.ts'
import { tailnetErrorKey } from '../src/api/tailnet-error.ts'

const state = { lang: 'en' as 'en' | 'es', catalogs: { en, es }, discarded: 0 }
;(globalThis as any).__tailnetLanguage = state
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (!(context.parentURL ?? '').includes('/ui/src/')) return next(specifier, context)
    if (/i18n\/index\.ts$/.test(specifier)) return { url: 'faro-tailnet-test:i18n', shortCircuit: true }
    if (/(?:^|\/)platform(?:\.ts)?$/.test(specifier)) return { url: 'faro-tailnet-test:platform', shortCircuit: true }
    if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'faro-tailnet-test:i18n') return { format: 'module', source: `const s = globalThis.__tailnetLanguage; export const lang = 'en'; export const t = k => s.catalogs[s.lang][k.split('.')[1]];`, shortCircuit: true }
    if (url === 'faro-tailnet-test:platform') return { format: 'module', source: `
      export const resetTailnetPort = () => {}
      export const platform = 'mobile'; export const biometricError = e => e;
      export const mobileOS = () => 'ios'; export const mobileNodeName = () => 'faro-iphone';
      export const endpointUrl = (e, p) => e.baseUrl + p;
      export const FaroTailscale = { addListener: async () => ({ remove() {} }), start: async () => ({ state: 'running' }) };
      export const FaroSecure = { createKey: async () => ({ publicKey: 'FAKE', secureEnclave: true }), discardKey: async () => { globalThis.__tailnetLanguage.discarded++ } };
      export const tailnetEndpoint = async () => ({ baseUrl: 'http://fixture.invalid' });
      export const storedDeviceToken = async () => undefined;
      export const tokenHash = () => { throw new Error('unexpected hash') };
      export const savePairing = () => { throw new Error('refused pairing saved') };
    `, shortCircuit: true }
    return next(url, context)
  },
})
const { ApiError, FaroClient } = await import('../src/api/client.ts')
const { pairWithMac, PairError } = await import('../src/pairing/flow.ts')
const fetchBefore = globalThis.fetch
after(() => { globalThis.fetch = fetchBefore; hooks.deregister(); delete (globalThis as any).__tailnetLanguage })

test('C063: pairing and API refusals use the phone language for every sidecar code', async () => {
  const codes = ['tailnet_other_user', 'tailnet_tagged', 'tailnet_not_connected', 'tailnet_this_mac', 'tailnet_unknown_peer', 'tailnet_unreachable']
  for (const language of ['en', 'es'] as const) {
    state.lang = language
    for (const code of codes) {
      const key = tailnetErrorKey(code)!.split('.')[1] as keyof typeof en
      const expected = state.catalogs[language][key]
      const error = new ApiError('older server fallback', 403, code)
      assert.equal(error.message, expected)
      assert.equal(error.code, code)
      globalThis.fetch = async () => Response.json({ error: 'older server fallback', code }, { status: 403 })
      await assert.rejects(pairWithMac({ mode: 'tailscale', host: 'faro-mac.tail1234.ts.net', port: 80, secret: 'FAKE', name: 'Faro' }, {
        deviceName: 'FAKE iPhone', stage() {}, cancelled: () => false, confirmDirect: async () => false,
      }), (e: unknown) => e instanceof PairError && e.kind === 'refused' && e.said === expected)
    }
  }
  assert.equal(state.discarded, 12)
})

test('C063: old servers and unrelated authentication codes retain their own message', () => {
  for (const code of [undefined, 'expired', 'revoked', 'unknown', 'future_code', '__proto__']) {
    assert.equal(tailnetErrorKey(code), undefined)
    assert.equal(new ApiError('server message', 401, code).message, 'server message')
  }
})

test('a confirmed refusal reaches the pairing screen exactly once when reads overlap', async () => {
  const client = new FaroClient({ baseUrl: 'http://fixture.invalid', token: 'fixture' })
  const reasons: string[] = []
  client.onUnauthorized = reason => reasons.push(reason)
  globalThis.fetch = async () => Response.json({ code: 'revoked' }, { status: 401 })
  await Promise.all([assert.rejects(client.get('/api/state')), assert.rejects(client.get('/api/devices/me'))])
  assert.deepEqual(reasons, ['revoked'])
})
