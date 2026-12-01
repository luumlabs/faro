import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connect, createServer } from 'node:tls'

const arch = { amd64: 'x64', arm64: 'arm64' }[process.argv[2]]
const platform = process.argv[4] ?? 'linux'
assert.ok(platform === 'linux' || (platform === 'darwin' && arch === 'arm64'))
assert.equal(process.platform, platform)
assert.ok(arch)
assert.equal(process.arch, arch)
const expected = { node: '26.13.0', modules: '147', openssl: '3.5.9', icu: '78.3' }
for (const [name, value] of Object.entries(expected)) assert.equal(process.versions[name], value, name)
assert.equal(process.config.variables.node_shared_openssl, false)
// Also inspect the actual executable when packaging a previously built runtime.
const noticeDirectory = process.argv[3]
if (noticeDirectory) {
  const license = readFileSync(join(noticeDirectory, 'Node-LICENSE'))
  const heading = Buffer.from('\n\nNotices from the bundled JavaScript sources\n\n')
  const boundary = license.indexOf(heading)
  assert.ok(boundary > 0, 'Missing JavaScript license notices')
  assert.equal(createHash('sha256').update(license.subarray(0, boundary)).digest('hex'),
    '8e603aa87c70d36e497004f0dec63111511cb61b7d65ace12e10ea791599286c', 'Upstream Node license changed')
  const jsNotices = license.subarray(boundary + heading.length).toString()
  for (const name of ['lib/internal/tty.js', 'lib/internal/util/inspect.js', 'deps/undici/undici.js']) {
    assert.ok(jsNotices.includes(name + '\n'), 'Missing bundled JavaScript notice')
  }
  const assembly = readFileSync(join(noticeDirectory, 'OPENSSL-NOTICE'), 'utf8')
  const contacts = text => new Set(text.match(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi) ?? [])
  const jsContacts = contacts(jsNotices)
  const assemblyContacts = contacts(assembly)
  assert.equal(jsContacts.size, 2, 'Incomplete bundled JavaScript notices')
  assert.equal(assemblyContacts.size, arch === 'arm64' ? 2 : 1, 'Incomplete assembly notices')
  const binary = readFileSync(process.execPath)
  for (const contact of [...jsContacts, ...assemblyContacts]) {
    assert.ok(!binary.includes(contact), 'A relocated attribution is still embedded in the executable')
  }
}
assert.equal(typeof Temporal.Instant.from('2025-01-01T00:00:00Z').epochNanoseconds, 'bigint')
assert.equal(new Intl.NumberFormat('es-ES').format(1.5), '1,5')
assert.equal(createHash('sha256').update('abc').digest('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
const payload = Buffer.from('Faro runtime')
const key = randomBytes(32)
const nonce = randomBytes(12)
const cipher = createCipheriv('aes-256-gcm', key, nonce)
const encrypted = Buffer.concat([cipher.update(payload), cipher.final()])
const decipher = createDecipheriv('aes-256-gcm', key, nonce)
decipher.setAuthTag(cipher.getAuthTag())
assert.deepEqual(Buffer.concat([decipher.update(encrypted), decipher.final()]), payload)
for (const [type, options, digest] of [['ed25519', {}, null], ['ec', { namedCurve: 'prime256v1' }, 'sha256']]) {
  const { publicKey, privateKey } = generateKeyPairSync(type, options)
  const signature = sign(digest, payload, privateKey)
  assert.ok(verify(digest, payload, publicKey, signature))
  assert.equal(verify(digest, Buffer.from('different'), publicKey, signature), false)
}
const db = new DatabaseSync(':memory:')
assert.equal(db.prepare('SELECT 42 AS value').get().value, 42)
db.close()
const dir = mkdtempSync(join(tmpdir(), 'faro-runtime-'))
try {
  // The LibreSSL CLI shipped by macOS uses the original spelling of this option.
  const unencrypted = platform === 'darwin' ? '-nodes' : '-noenc'
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', unencrypted, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'ignore' })
  const cert = readFileSync(join(dir, 'cert.pem'))
  const server = createServer({ key: readFileSync(join(dir, 'key.pem')), cert, minVersion: 'TLSv1.3' }, socket => socket.end(payload))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const client = connect({ host: '127.0.0.1', port: server.address().port, ca: cert, minVersion: 'TLSv1.3' })
    client.setTimeout(5000, () => client.destroy(new Error('TLS verification timed out')))
    const received = []
    for await (const chunk of client) received.push(chunk)
    assert.ok(client.authorized)
    assert.deepEqual(Buffer.concat(received), payload)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log('Verified Node ABI, architecture, ICU, Temporal, SQLite, hashes, AES-GCM, signatures and an authenticated TLS 1.3 connection.')
