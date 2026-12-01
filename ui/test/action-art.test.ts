import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actionKind } from '../src/components/chat/action-art.ts'
import { describeStep } from '../src/components/chat/steps.ts'

/* Which small painting goes beside the line while Faro works (art/ActionArt.tsx). */

test('nothing under way is the lighthouse; a step is painted by what it does', () => {
  assert.equal(actionKind(), 'think')
  assert.equal(actionKind({ name: 'browser_open', icon: 'globe' }), 'sail')
  assert.equal(actionKind({ name: 'web_search', icon: 'search' }), 'look')
  assert.equal(actionKind({ name: 'memory_remember', icon: 'memory' }), 'memory')
  assert.equal(actionKind({ name: 'mac_click', icon: 'laptop' }), 'mac')
  assert.equal(actionKind({ name: 'purchase_authorize', icon: 'card' }), 'coin')
  assert.equal(actionKind({ name: 'task_schedule', icon: 'tasks' }), 'time')
  // Mail is told apart by the step's name, whatever icon its family has.
  assert.equal(actionKind({ name: 'proton_mail_read', icon: 'plug' }), 'mail')
  assert.equal(actionKind({ name: 'mail_send', icon: 'send' }), 'mail')
  // A family with no painting of its own is the lighthouse, never nothing.
  assert.equal(actionKind({ name: 'agent_ask', icon: 'team' }), 'think')
})

test('the real steps land on a painting through their own icon', () => {
  const kind = (name: string, args: Record<string, unknown> = {}) => {
    const view = describeStep({ id: 'x', name, args } as any, new Map(), false)
    return actionKind({ name, icon: view.icon })
  }
  assert.equal(kind('browser_open', { url: 'https://example.com' }), 'sail')
  assert.equal(kind('web_search', { query: 'precio del oro' }), 'look')
  assert.equal(kind('memory_search', { query: 'x' }), 'memory')
  // Reading a page is a page turning, not a boat: its line says «Leyendo…».
  assert.equal(kind('web_fetch', { url: 'https://example.com/faros' }), 'read')
})
