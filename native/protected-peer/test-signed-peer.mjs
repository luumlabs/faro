import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'

const verify = createRequire(import.meta.url)(process.argv[3]).verifyPeer
const probe = spawn(process.argv[2], [], { stdio: ['pipe', 'pipe', 'inherit'] })
const lines = createInterface({ input: probe.stdout })[Symbol.asyncIterator]()
const next = async () => {
  const result = await Promise.race([lines.next(), new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('probe timed out')), 5000); t.unref() })])
  assert.equal(result.done, false); return JSON.parse(result.value)
}
const endpoint = await next()
const socket = createConnection(endpoint.path)
socket.on('error', () => undefined)
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
if (process.argv[4] === 'reject') {
  assert.equal(verify(socket._handle.fd, probe.pid), false, 'untrusted desktop identity is rejected')
  await new Promise(resolve => setTimeout(resolve, 300))
  probe.stdin.write('check\n'); assert.deepEqual(await next(), { authorized: false })
  socket.destroy(); probe.stdin.write('quit\n'); probe.stdin.end()
  console.log('Same-user lateral client rejected by both signed peers; no task grant admitted.')
  process.exit(0)
}
assert.equal(verify(socket._handle.fd, probe.pid), true, 'kernel peer matches signed native engine')
assert.equal(verify(socket._handle.fd, probe.pid + 1), false, 'wrong process ID fails')
assert.equal(verify(-1, probe.pid), false, 'invalid descriptor fails')
let buffered = Buffer.alloc(0), resolveReply
socket.on('data', chunk => {
  buffered = Buffer.concat([buffered, chunk])
  if (buffered.length >= 4 && buffered.length >= buffered.readUInt32BE(0) + 4) {
    const size = buffered.readUInt32BE(0), reply = JSON.parse(buffered.subarray(4, size + 4))
    buffered = buffered.subarray(size + 4); resolveReply?.(reply)
  }
})
const runId = randomUUID(), conversationId = randomUUID()
async function request(operation) {
  const id = randomUUID(), data = Buffer.from(JSON.stringify({ version: 1, id, operation, challenge: endpoint.challenge, runId, conversationId }))
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
  const reply = new Promise(resolve => { resolveReply = resolve })
  socket.write(Buffer.concat([length, data])); const result = await reply
  assert.equal(result.id, id); assert.equal(result.ok, true)
}
try {
  probe.stdin.write('check\n'); assert.deepEqual(await next(), { authorized: false })
  // A signed local grant is only the first boundary. This probe has no
  // installed Broker, so even a valid grant cannot authorize GUI work.
  await request('grant'); probe.stdin.write('check\n'); assert.deepEqual(await next(), { authorized: false })
  await request('revoke'); probe.stdin.write('check\n'); assert.deepEqual(await next(), { authorized: false })
  await request('grant'); socket.destroy()
  await new Promise(resolve => setTimeout(resolve, 300))
  probe.stdin.write('check\n'); assert.deepEqual(await next(), { authorized: false })
  console.log('Signed native/desktop peers verified; wrong PID refused; grant and revoke acknowledged; GUI validation requires an installed Broker.')
} finally { socket.destroy(); probe.stdin.write('quit\n'); probe.stdin.end() }
