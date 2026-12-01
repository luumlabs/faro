import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canOpenCollaborationConnection, readableCollaborationPermission, validCollaborationOrigin } from '../src/components/collaboration-model.ts'
import type { CollaborationPermission, CollaborationStatus } from '../../shared/collaboration.ts'

const permission: CollaborationPermission = {
  version: 1, requestId: 'request-fixture', requester: { id: 'finance', name: 'Finance', role: 'specialist' }, recipient: { id: 'faro', name: 'Faro', role: 'main' },
  operation: 'knowledge', purpose: 'Identificar un movimiento concreto.', sharedData: [{ kind: 'transaction', fields: ['comercio', 'fecha', 'importe'], preview: 'Tienda de prueba · 5 nov · 8,53 USD' }],
  capabilities: [], resources: [], allowedActions: ['Responder con información que ya conoce.'], forbiddenActions: ['Hacer pagos.'], duration: { kind: 'once' }, fingerprint: 'scope-fixture',
}

test('the displayed scope requires complete known schema and an explicit duration', () => {
  assert.equal(readableCollaborationPermission(permission), true)
  for (const patch of [{ version: 2 }, { duration: { kind: 'always' } }, { fingerprint: '' }, { sharedData: null }, { recipient: null }, { resources: [{ kind: 'website', origin: 'https://example.com/?token=secret' }] }, { duration: { kind: 'until', expiresAt: 'invalid' } }]) {
    assert.equal(readableCollaborationPermission({ ...permission, ...patch }), false)
  }
  assert.equal(readableCollaborationPermission({ ...permission, duration: { kind: 'until_revoked' } }), true)
})

test('resources cannot smuggle credentials or an action into a displayed origin', () => {
  assert.equal(validCollaborationOrigin('https://example.com'), true)
  for (const origin of ['https://user:secret@example.com', 'https://example.com/pay', 'https://example.com#secret', 'javascript:alert(1)', 'https://example.com?token=secret', 'http://example.com']) assert.equal(validCollaborationOrigin(origin), false)
})

test('only the server connection state with a real conversation may offer opening a connection', () => {
  const status: CollaborationStatus = { id: 'request-fixture', requester: permission.requester, recipient: permission.recipient, operation: 'knowledge', purpose: permission.purpose, state: 'unknown', approvalId: null, connection: null, result: null, reason: null, createdAt: '', updatedAt: '' }
  const connection = { origin: 'https://example.com', reason: 'Falta iniciar sesión.', conversationId: 'connection-fixture' }
  assert.equal(canOpenCollaborationConnection(status), false)
  assert.equal(canOpenCollaborationConnection({ ...status, connection }), false)
  assert.equal(canOpenCollaborationConnection({ ...status, connection, state: 'pending_permission' }), false)
  assert.equal(canOpenCollaborationConnection({ ...status, connection, state: 'pending_connection' }), true)
  assert.equal(canOpenCollaborationConnection({ ...status, connection: { ...connection, conversationId: null }, state: 'pending_connection' }), false)
  assert.equal(canOpenCollaborationConnection({ ...status, connection: { ...connection, origin: 'https://example.com/?token=secret' }, state: 'pending_connection' }), false)
})
