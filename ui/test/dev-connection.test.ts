/*
 * Web development mode: the server and its access token arrive in the URL hash. The invariant, for any interface
 * that ever accepts a credential in a URL: once read, it is no longer in the URL.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readDevConnection } from '../src/api/dev-connection.ts'

function env(hash: string, stored: Record<string, string> = {}) {
  const store = new Map(Object.entries(stored))
  const urls: string[] = []
  return {
    urls,
    store,
    env: { hash, path: '/index.html?mobile', storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }, replace: (u: string) => void urls.push(u) },
  }
}

test('a token read from the hash is taken out of the address bar and still connects', () => {
  const w = env('#server=http%3A%2F%2F127.0.0.1%3A8787&token=s3cret-admin')
  assert.deepEqual(readDevConnection(w.env), { baseUrl: 'http://127.0.0.1:8787', token: 's3cret-admin' })
  assert.deepEqual(w.urls, ['/index.html?mobile'])
  assert.ok(!w.urls.join().includes('s3cret'), 'not a trace of it in the URL')
  // The next load (no hash) connects from what was remembered, and touches nothing.
  const next = env('', Object.fromEntries(w.store))
  assert.deepEqual(readDevConnection(next.env), { baseUrl: 'http://127.0.0.1:8787', token: 's3cret-admin' })
  assert.deepEqual(next.urls, [])
})

test('a token alone, or with a broken pair, is removed all the same', () => {
  const w = env('#token=s3cret-admin')
  assert.equal(readDevConnection(w.env), null)
  assert.deepEqual(w.urls, ['/index.html?mobile'])
  assert.equal(w.store.size, 0, 'half a pair is not remembered')
})

test('the rest of the hash stays exactly as it was; a hash without them is not rewritten', () => {
  const w = env('#visuals&server=http%3A%2F%2Fx&token=t0k&tab=2')
  readDevConnection(w.env)
  assert.deepEqual(w.urls, ['/index.html?mobile#visuals&tab=2'])
  const plain = env('#visuals')
  assert.equal(readDevConnection(plain.env), null)
  assert.deepEqual(plain.urls, [])
})

test('the app reads the hash only through it', () => {
  const src = readFileSync(new URL('../src/api/platform.ts', import.meta.url), 'utf8')
  assert.ok(src.includes('readDevConnection(') && !/params\.get\('token'\)/.test(src))
})
