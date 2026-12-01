import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { ProtectedAccessClient } from '../src/protected-access.ts'
import { protectedEndpoint } from '../../shared/protected-access.ts'
import { setLanguage } from '../src/i18n/index.ts'
setLanguage('en')

async function fixture(verify = true) {
  const directory = await mkdtemp(`/tmp/faro-pa-${process.getuid!()}-`)
  await chmod(directory, 0o700)
  const path = directory + '/socket', challenge = randomUUID()
  const calls: any[] = [], sockets = new Set<Socket>()
  let delay: (() => Promise<void>) | undefined
  let malformed = false
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    let buffered = Buffer.alloc(0)
    socket.on('data', async chunk => {
      buffered = Buffer.concat([buffered, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      while (buffered.length >= 4 && buffered.length >= buffered.readUInt32BE(0) + 4) {
        const size = buffered.readUInt32BE(0), value = JSON.parse(buffered.subarray(4, size + 4).toString())
        buffered = buffered.subarray(size + 4); calls.push(value)
        if (value.operation === 'grant') await delay?.()
        const reply = Buffer.from(JSON.stringify({ version: 1, id: value.id, ok: true }))
        const length = Buffer.alloc(4); length.writeUInt32BE(malformed ? 99_999 : reply.length)
        socket.write(Buffer.concat([length, reply]))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(path, resolve)); await chmod(path, 0o600)
  const client = new ProtectedAccessClient(() => verify)
  const scope = { endpoint: { path, challenge, pid: process.pid }, runId: randomUUID(), conversationId: 'chat_1' }
  return { client, scope, calls, setDelay(value: () => Promise<void>) { delay = value }, setMalformed() { malformed = true }, async close() {
    client.close(); for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true })
  } }
}

test('only bounded private endpoint paths can be used', () => {
  const endpoint = { path: `/tmp/faro-pa-${process.getuid!()}-ABC123/socket`, challenge: randomUUID(), pid: process.pid }
  assert.equal(protectedEndpoint(endpoint, process.getuid!()), true)
  for (const path of ['/tmp/anything', endpoint.path + '/..', endpoint.path.replace('ABC123', '../ABC123')]) assert.equal(protectedEndpoint({ ...endpoint, path }, process.getuid!()), false)
  assert.equal(protectedEndpoint({ ...endpoint, pid: -1 }, process.getuid!()), false)
})

test('grant carries runtime identity; revoke prevents later grants for that run', async () => {
  const f = await fixture()
  try {
    await f.client.grant(f.scope); await f.client.revoke(f.scope)
    await assert.rejects(f.client.grant(f.scope), /ended/)
    assert.deepEqual(f.calls.map(c => c.operation), ['grant', 'revoke'])
    assert.equal(f.calls[0].challenge, f.scope.endpoint.challenge)
    assert.equal(f.calls[0].runId, f.scope.runId)
  } finally { await f.close() }
})

test('a late grant acknowledgement cannot revive a finished run', async () => {
  const f = await fixture(); let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  f.setDelay(() => held)
  try {
    const grant = f.client.grant(f.scope)
    const rejected = assert.rejects(grant, /ended/)
    while (!f.calls.length) await new Promise(resolve => setTimeout(resolve, 2))
    await f.client.revoke(f.scope); release(); await rejected
    assert.equal(f.calls.at(-1).operation, 'revoke')
  } finally { release(); await f.close() }
})

test('a same-user socket with the wrong signed peer receives no scope', async () => {
  const f = await fixture(false)
  try { await assert.rejects(f.client.grant(f.scope), /signature/); assert.equal(f.calls.length, 0) }
  finally { await f.close() }
})

test('oversized native replies close the channel and reject pending work', async () => {
  const f = await fixture(); f.setMalformed()
  try { await assert.rejects(f.client.grant(f.scope), /frame/); assert.equal(f.calls.length, 1) }
  finally { await f.close() }
})

test('disconnect while awaiting a grant rejects work and cannot reconnect that request', async () => {
  const f = await fixture(); let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve }); f.setDelay(() => held)
  try {
    const rejected = assert.rejects(f.client.grant(f.scope), /closed/)
    while (!f.calls.length) await new Promise(resolve => setTimeout(resolve, 2))
    f.client.close(); await rejected
  } finally { release(); await f.close() }
})
