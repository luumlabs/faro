import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { healthAct } from '../src/components/health.ts'

// «Algo no funciona» in the Bitácora: every line comes with what fixes it, done by Faro as far as it can (not
// everyone is technical).

test('each thing that does not work has its hand: the guide, the sign-in, or the place in Ajustes', () => {
  // On the Mac, missing permissions get the guide that opens each list; the private network signs in.
  assert.deepEqual(healthAct('mac', true, true), { kind: 'mac' })
  assert.deepEqual(healthAct('tailnet', true, true), { kind: 'tailnet' })
  assert.deepEqual(healthAct('tailnet', true, false), { kind: 'settings', level: 'root' })
  // A model that is not connected, a connection that needs her: the place where it is fixed.
  assert.deepEqual(healthAct('provider:deepseek', true, true), { kind: 'settings', level: 'modelo' })
  assert.deepEqual(healthAct('provider-setup:openai', false, false), { kind: 'settings', level: 'modelo' })
  // Search by meaning paused because the provider has no credit: the same place, where the key or the balance is fixed.
  assert.deepEqual(healthAct('embeddings', false, false), { kind: 'settings', level: 'modelo' })
  assert.deepEqual(healthAct('connector:mcp_1', false, false), { kind: 'settings', level: 'conexiones' })
  // What is done at the Mac has no button on the iPhone: the sentence says where.
  assert.equal(healthAct('mac', false, false), null)
  assert.equal(healthAct('tailnet', false, false), null)
  assert.equal(healthAct('push', false, false), null)
  // A part this app does not know keeps its sentence and nothing else.
  assert.equal(healthAct('algo-nuevo', true, true), null)
})

test('the guide opens the exact list, waits, and goes on to the next one by itself', () => {
  const guide = readFileSync(new URL('../src/ajustes/Mac.tsx', import.meta.url), 'utf8')
  const body = guide.slice(guide.indexOf('export function MacGuide'), guide.indexOf('export function useMacAfar'))
  // The button asks the Mac app to open that permission's own list (and to repair a stale row where it can).
  assert.match(body, /bridge\?\.openPrivacyPane\?\.\(pane\)/)
  assert.match(body, /bridge\.repairPrivacyPane\(pane\)/)
  // Once the list she was at is granted and another is missing, that one opens without her asking.
  assert.match(body, /if \(done && !waiting && access && !missingPanes\(access\)\.includes\(done\) && next\) fix\(next, 'grant'\)/)
  // Where it cannot guide (the iPhone, no bridge), the server's sentence stays.
  assert.match(body, /if \(platform !== 'desktop' \|\| !bridge\?\.openPrivacyPane \|\| !access\) return <>\{fallback\}<\/>/)
  // The Bitácora and Ajustes use it for the Mac's part (with optional dismiss/restore action).
  assert.match(readFileSync(new URL('../src/ui/Trouble.tsx', import.meta.url), 'utf8'), /act\?\.kind === 'mac' \? <MacGuide label=\{p\.label\} fallback=\{plain\} onAside=\{onAside\} asideLabel=\{asideLabel\} \/> : plain/)
})
