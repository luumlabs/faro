import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { once } from 'node:events'
import { Mail, bridgeFailure, deliveredTo, htmlToText, isoDate, type BridgeConfig } from '../mcp/proton/src/mail.ts'

// Audit 3, B011 / B078 / B113: how the bundled Proton Mail connector reads dates, tells a refused password and reports
// who a message reached. Nothing here talks to Proton: a fake client, a fake transport and a fake IMAP server on loopback.

const config = (over: Partial<BridgeConfig> = {}): BridgeConfig => ({ host: '127.0.0.1', imapPort: 1, smtpPort: 1, user: 'ana@proton.me', pass: 'bridge-pass', from: 'ana@proton.me', ...over })

/** A Mail whose IMAP client is a fake one, as `imap()` hands it back while it is usable. */
function withClient(client: object, cfg = config()) {
  const mail = new Mail(cfg)
  ;(mail as any).client = { usable: true, getMailboxLock: async () => ({ release() {} }), ...client }
  return mail
}

/** A Mail whose SMTP transport answers like nodemailer after the server's replies. */
function withTransport(sendMail: (message: any) => Promise<object>) {
  const mail = new Mail(config())
  ;(mail as any).smtp = () => ({ sendMail })
  return mail
}

test('B011 · one message with a date nobody can parse does not stop the listing of the others', async () => {
  const garbage = 'Tue, 45 Foo 2026 10:00:00 +0000'
  const messages = [
    { uid: 3, envelope: { date: garbage, from: [{ address: 'spam@x.test' }], subject: 'win' }, internalDate: new Date('2026-05-02T08:00:00Z'), flags: new Set<string>(), size: 10 },
    { uid: 2, envelope: { date: garbage, from: [{ address: 'spam@x.test' }], subject: 'win again' }, internalDate: garbage, flags: new Set<string>(), size: 10 },
    { uid: 1, envelope: { date: new Date('2026-05-01T10:00:00Z'), from: [{ name: 'Ana', address: 'ana@x.test' }], subject: 'hola' }, internalDate: new Date('2026-05-01T10:00:05Z'), flags: new Set(['\\Seen']), size: 20 },
  ]
  const mail = withClient({
    search: async () => [1, 2, 3],
    fetch: async function* () { yield* messages },
  })
  const rows = await mail.search({})
  assert.deepEqual(rows.map((r) => r.uid), [3, 2, 1], 'every message is listed')
  // The envelope's date is unreadable: the arrival date stands in for it, and when that is unreadable too there is none.
  assert.deepEqual(rows.map((r) => r.date), ['2026-05-02T08:00:00.000Z', null, '2026-05-01T10:00:00.000Z'])
})

test('B011 · isoDate reads dates, ISO text and nothing else', () => {
  assert.equal(isoDate(new Date('2026-01-02T03:04:05Z')), '2026-01-02T03:04:05.000Z')
  assert.equal(isoDate('2026-01-02T03:04:05Z'), '2026-01-02T03:04:05.000Z')
  for (const bad of ['Tue, 45 Foo 2026 10:00:00 +0000', '25:00:00', new Date('x'), undefined, null, '']) assert.equal(isoDate(bad), null, String(bad))
})

/** A tiny IMAP server that answers every LOGIN or AUTHENTICATE with Bridge's refusal. */
async function refusingImap() {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('* OK IMAP4rev1 Bridge ready\r\n')
    let buf = ''
    socket.on('data', (d) => {
      buf += d
      for (let nl; (nl = buf.indexOf('\r\n')) >= 0; ) {
        const [tag, command] = buf.slice(0, nl).split(' ')
        buf = buf.slice(nl + 2)
        if (command === 'CAPABILITY') socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`)
        else if (command === 'ID') socket.write(`* ID NIL\r\n${tag} OK done\r\n`)
        else if (command === 'LOGIN' || command === 'AUTHENTICATE') socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`)
        else socket.write(`${tag} BAD unexpected\r\n`)
      }
    })
    socket.on('error', () => undefined)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { port: (server.address() as net.AddressInfo).port, close: () => { for (const s of sockets) s.destroy(); server.close() } }
}

test('B078 · a password Bridge refuses is told as that, with the real library', async () => {
  const bridge = await refusingImap()
  try {
    const mail = new Mail(config({ imapPort: bridge.port }))
    await assert.rejects(mail.status(), /Bridge rechazó la contraseña/)
  } finally {
    bridge.close()
  }
})

test('B078 · the refusal is told the same for IMAP (authenticationFailed) and SMTP (EAUTH); other failures keep their words', async () => {
  const refused = /Bridge rechazó la contraseña/
  assert.match(bridgeFailure(Object.assign(new Error('Command failed'), { authenticationFailed: true })).message, refused)
  assert.match(bridgeFailure(Object.assign(new Error('Invalid login: 535 5.7.8 Authentication failed'), { code: 'EAUTH' })).message, refused)
  assert.match(bridgeFailure(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })).message, /no está abierto/)
  assert.match(bridgeFailure(new Error('Command failed')).message, /No pude conectar con Bridge: Command failed/)
  const eauth = Object.assign(new Error('Invalid login'), { code: 'EAUTH' })
  await assert.rejects(withTransport(async () => { throw eauth }).send({ to: 'x@y.test', body: 'hola' }), refused)
  await assert.rejects(withTransport(async () => { throw eauth }).invite({ title: 'Cena', start: '2026-06-01T20:00:00Z', attendees: 'x@y.test' }), refused)
  const other = new Error('Greeting never received')
  await assert.rejects(withTransport(async () => { throw other }).send({ to: 'x@y.test', body: 'hola' }), /Greeting never received/)
})

test('B113 · a message one recipient did not take says who it did not reach', async () => {
  const partial = withTransport(async () => ({ messageId: '<m1@x>', accepted: ['good@x.test'], rejected: ['bad@x.test'] }))
  const sent: any = await partial.send({ to: 'good@x.test, bad@x.test', body: 'hola' })
  assert.deepEqual([sent.sent, sent.to, sent.rejected], [true, 'good@x.test', ['bad@x.test']])
  assert.match(sent.aviso, /bad@x\.test/)
  const invited: any = await partial.invite({ title: 'Cena', start: '2026-06-01T20:00:00Z', attendees: 'good@x.test, Bad@x.test' })
  assert.deepEqual(invited.attendees, ['good@x.test'])
  assert.deepEqual(invited.rejected, ['bad@x.test'])
  assert.match(invited.aviso, /bad@x\.test/)
  // Everyone took it: the answer is as it was.
  const all = withTransport(async () => ({ messageId: '<m2@x>', accepted: ['a@x.test', { address: 'b@x.test', name: '' }], rejected: [] }))
  const full: any = await all.send({ to: 'a@x.test, b@x.test', body: 'hola' })
  assert.deepEqual(full, { sent: true, messageId: '<m2@x>', to: 'a@x.test, b@x.test' })
  assert.deepEqual(deliveredTo({ accepted: [{ address: 'b@x.test' }], rejected: undefined }), { accepted: ['b@x.test'], rejected: [] })
})

// Audit 4, C029: the HTML fallback of a mail read is one walk over the text, not patterns that start over at every opening.

const mime = (html: string) => Buffer.from(['From: Ana <ana@x.test>', 'To: yo@proton.me', 'Subject: hola', 'Message-ID: <1@x.test>', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', html].join('\r\n'))

test('C029 · a mail whose HTML is a megabyte of openings that never close is read at once, and the connector answers meanwhile', async () => {
  const mail = withClient({ fetchOne: async () => ({ source: mime('<head>'.repeat(300_000)) }) })
  const start = performance.now()
  const read = await mail.read('INBOX', 7)
  const ms = performance.now() - start
  assert.equal(read.uid, 7)
  assert.equal(read.body, '')
  // 240 KB of «<head>» took 0.7 s with the old patterns and 1 MB about 13 s: the walk takes a few milliseconds.
  assert.ok(ms < 2000, `${Math.round(ms)} ms`)
})

test('C029 · htmlToText: openings and « < » runs that never close finish at once, and an ordinary mail reads as before', () => {
  const MB = 1_000_000
  const fill = (unit: string) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB)
  for (const [name, html] of Object.entries({ head: fill('<head>'), script: fill('<script>'), style: fill('<style '), lt: fill('<'), 'lt with a far >': `${fill('< ')}>`, tags: fill('<b'), 'nested then one close': `${fill('<head><script>')}</head>` })) {
    const start = performance.now()
    assert.equal(typeof htmlToText(html), 'string', name)
    assert.ok(performance.now() - start < 2000, `${name}: ${Math.round(performance.now() - start)} ms`)
  }
  const text = htmlToText('<html><head><title>x</title><style>p{}</style></head><body><p>Hola&nbsp;Ana</p><div>3 &lt; 5 &amp;amp; m&aacute;s<br/>fin</div><SCRIPT>alert(1)</SCRIPT><ul><li>uno</li><li>dos</li></ul></body></html>')
  assert.equal(text, 'Hola Ana\n 3 < 5 &amp; m&aacute;s\nfin\n uno\n dos')
  // An opening that never closes stays as text, like the server's page reader leaves it.
  assert.equal(htmlToText('<p>a</p><script'), 'a\n<script')
})
