import { bridgeCertificate } from './support/bridge-certificate.ts'
import { passCliSha256 } from '../mcp/proton/src/pass.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import tls from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import { ProtonSetup, protonRoutes } from '../src/services/proton-setup.ts'
import { certFromPem, pinnedTls, probeStartTls } from '../mcp/proton/src/pin.ts'
import { exec as realExec, type Exec } from '../mcp/proton/src/cli.ts'
import { waitFor } from './support/wait.ts'
import { psShowsEnvironments, startedWith } from './support/ps.ts'

const BRIDGE = bridgeCertificate()
const OTHER = bridgeCertificate()
const fp = (pem: string) => new X509Certificate(pem).fingerprint256
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `faro-proton-${p}-`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A stand-in for Bridge: IMAP and SMTP with STARTTLS and a self-signed certificate (changeable per side). */
async function fakeBridge(imapPair = BRIDGE, smtpPair = imapPair) {
  const pairs = { imap: imapPair, smtp: smtpPair }
  const wrap = (sock: net.Socket, pair: typeof BRIDGE) => new tls.TLSSocket(sock, { isServer: true, secureContext: tls.createSecureContext(pair) }).on('error', () => undefined)
  const imap = net.createServer((sock) => {
    sock.on('error', () => undefined)
    sock.write('* OK [CAPABILITY IMAP4rev1 STARTTLS] Proton Mail Bridge ready\r\n')
    sock.once('data', (d) => {
      sock.write(`${d.toString().split(' ')[0]} OK Begin TLS negotiation now\r\n`)
      wrap(sock, pairs.imap)
    })
  })
  const smtp = net.createServer((sock) => {
    sock.on('error', () => undefined)
    sock.write('220 127.0.0.1 ESMTP Service Ready\r\n')
    const onData = (d: Buffer) => {
      const line = d.toString()
      if (/^EHLO/i.test(line)) sock.write('250-127.0.0.1\r\n250-STARTTLS\r\n250 AUTH PLAIN LOGIN\r\n')
      else if (/^STARTTLS/i.test(line)) {
        sock.off('data', onData)
        sock.write('220 Ready to start TLS\r\n')
        wrap(sock, pairs.smtp)
      }
    }
    sock.on('data', onData)
  })
  await Promise.all([new Promise<void>((r) => imap.listen(0, '127.0.0.1', r)), new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r))])
  return {
    pairs,
    imapPort: (imap.address() as net.AddressInfo).port,
    smtpPort: (smtp.address() as net.AddressInfo).port,
    close: () => (imap.close(), smtp.close()),
  }
}

test('pin: STARTTLS probe reads Bridge certificate without sending credentials', async () => {
  const b = await fakeBridge()
  const imap = await probeStartTls('127.0.0.1', b.imapPort, 'imap')
  const smtp = await probeStartTls('127.0.0.1', b.smtpPort, 'smtp')
  assert.equal(imap.sha256, fp(BRIDGE.cert))
  assert.equal(smtp.sha256, fp(BRIDGE.cert))
  assert.equal(certFromPem(imap.pem).sha256, imap.sha256)
  b.close()
  const closed = net.createServer()
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
  const port = (closed.address() as net.AddressInfo).port
  closed.close()
  await assert.rejects(probeStartTls('127.0.0.1', port, 'imap'), (e: any) => e.code === 'ECONNREFUSED')
})

test('pin: TLS completes only against the pinned certificate', async () => {
  const server = tls.createServer(BRIDGE, (s) => s.end('hola')).on('tlsClientError', () => undefined)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  const connect = (opts: tls.ConnectionOptions) =>
    new Promise<string>((resolve, reject) => {
      const s = tls.connect({ host: '127.0.0.1', port, ...opts }, () => s.once('data', (d) => (resolve(d.toString()), s.destroy())))
      s.on('error', reject)
    })
  const pin = certFromPem(BRIDGE.cert)
  assert.equal(await connect(pinnedTls(pin)), 'hola')
  await assert.rejects(connect(pinnedTls({ pem: pin.pem, sha256: fp(OTHER.cert) })), /no es el que Faro conoce/)
  await assert.rejects(connect(pinnedTls(certFromPem(OTHER.cert))), /self.signed|certificate|unable/i)
  server.close()
})

// ── The setup service, with a fake Bridge and fake Proton CLIs ──

function memorySecrets() {
  const m = new Map<string, string>()
  return { get: async (k: string) => m.get(k), set: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k), map: m }
}

function fakeApp() {
  const dataDir = tmp('setup')
  const db = new Db(dataDir)
  const secrets = memorySecrets()
  const vault = new Vault(db, secrets)
  const app: any = { options: { dataDir }, db, secrets, vault, mcp: { servers: () => [], tools: () => [] } }
  return { app, dataDir, secrets, vault, cleanup: () => (db.close(), rmSync(dataDir, { recursive: true, force: true })) }
}

function script(path: string, body: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/**
 * The system tools the setup asks about Bridge, answered for a made-up Bridge in `apps`: the bundle verifies as
 * Proton's, and whatever listens on Bridge's ports is this test's process, «running» from inside that bundle.
 */
function bridgeInstalled(apps: string, listener: { program?: string; signed?: boolean } = {}) {
  const bundle = join(apps, 'Proton Mail Bridge.app')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  const exec = async (file: string, args: string[]) => {
    const tool = file.split('/').pop()!
    if (tool === 'lsof' && args.includes('-d')) return { code: 0, stdout: `p${process.pid}\nftxt\nn${listener.program ?? join(bundle, 'Contents', 'MacOS', 'bridge')}\n`, stderr: '' }
    if (tool === 'lsof') return { code: 0, stdout: `p${process.pid}\nf12\n`, stderr: '' }
    if (tool === 'codesign' && args[0] === '--verify' && args[1] === '-R') return { code: listener.signed === false ? 3 : 0, stdout: '', stderr: '' }
    if (tool === 'codesign' && args[0] === '--verify') return { code: 0, stdout: '', stderr: '' }
    if (tool === 'codesign') return { code: 0, stdout: '', stderr: 'Identifier=com.protonmail.bridge\nAuthority=Developer ID Application: Proton AG (2SB5Z68H26)\nTeamIdentifier=2SB5Z68H26\n' }
    if (tool === 'spctl') return { code: 0, stdout: '', stderr: `${args.at(-1)}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Proton AG (2SB5Z68H26)\n` }
    if (tool === 'plutil') return { code: 0, stdout: '3.30.0\n', stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  return { exec, bundle }
}

test('proton setup: Bridge password saved only after pinning; a changed certificate needs her yes to that very certificate', async () => {
  const { app, secrets, cleanup } = fakeApp()
  const apps = tmp('apps')
  const setup = new ProtonSetup(app, { appsDir: apps, exec: bridgeInstalled(apps).exec })
  const b = await fakeBridge()
  await assert.rejects(setup.saveMail({ email: 'ana@proton.me', password: 'short', imapPort: b.imapPort, smtpPort: b.smtpPort }), /contraseña que te muestra Bridge/)
  const r = await setup.saveMail({ email: 'Ana@Proton.me', password: 'bridge-generated-pass', imapPort: b.imapPort, smtpPort: b.smtpPort })
  assert.equal(r.email, 'ana@proton.me')
  assert.equal(r.fingerprint, fp(BRIDGE.cert))
  assert.equal(JSON.parse(secrets.map.get('proton:bridge-cert')!).sha256, fp(BRIDGE.cert))

  b.pairs.imap = OTHER
  b.pairs.smtp = OTHER
  await assert.rejects(setup.saveMail({ email: 'ana@proton.me', password: 'bridge-generated-pass', imapPort: b.imapPort, smtpPort: b.smtpPort }), (e: any) => e.status === 409)
  assert.equal(JSON.parse(secrets.map.get('proton:bridge-cert')!).sha256, fp(BRIDGE.cert), 'the old pin stays')
  // A yes to one certificate is not a yes to whichever one shows up.
  await assert.rejects(setup.saveMail({ email: 'ana@proton.me', password: 'bridge-generated-pass', imapPort: b.imapPort, smtpPort: b.smtpPort, trustCertificate: fp(BRIDGE.cert) }), (e: any) => e.status === 409 && e.fingerprint === fp(OTHER.cert))
  assert.equal(JSON.parse(secrets.map.get('proton:bridge-cert')!).sha256, fp(BRIDGE.cert))
  await setup.saveMail({ email: 'ana@proton.me', password: 'bridge-generated-pass', imapPort: b.imapPort, smtpPort: b.smtpPort, trustCertificate: fp(OTHER.cert) })
  assert.equal(JSON.parse(secrets.map.get('proton:bridge-cert')!).sha256, fp(OTHER.cert))

  b.pairs.smtp = BRIDGE
  await assert.rejects(setup.saveMail({ email: 'ana@proton.me', password: 'bridge-generated-pass', imapPort: b.imapPort, smtpPort: b.smtpPort, trustCertificate: fp(OTHER.cert) }), /certificados distintos/)
  b.close()

  setup.setProducts(['mail', 'nope'])
  const env = await setup.connectorEnv()
  assert.equal(env.PROTON_BRIDGE_USER, 'ana@proton.me')
  assert.equal(env.PROTON_BRIDGE_CERT_SHA256, fp(OTHER.cert))
  assert.ok(env.PROTON_BRIDGE_CERT_PEM!.includes('BEGIN CERTIFICATE'))
  assert.equal(env.PROTON_PASS_TOKEN, undefined)
  assert.throws(() => setup.setProducts([]), /al menos una/)
  cleanup()
})

test('proton setup: who listens on Bridge’s port is asked of the system itself, and this process is not Proton Mail Bridge', async () => {
  const { app, cleanup } = fakeApp()
  const apps = tmp('apps')
  const standIn = bridgeInstalled(apps)
  const b = await fakeBridge()
  // The system's own lsof for the listener (this very process), stand-ins only for the bundle's signature checks.
  const said: string[] = []
  const exec = async (file: string, args: string[], opts?: Parameters<typeof realExec>[2]) => {
    if (!file.endsWith('/lsof')) return standIn.exec(file, args)
    const r = await realExec(file, args, opts)
    said.push(r.stdout)
    return r
  }
  const setup = new ProtonSetup(app, { appsDir: apps, exec })
  assert.equal(await setup.bridgeListens(b.imapPort), false, 'node, running from outside the bundle, is not Bridge')
  assert.match(said[0]!, new RegExp(`^p${process.pid}$`, 'm'), 'the listener was found by its port')
  assert.ok(said[1]!.split('\n').includes(`n${realpathSync(process.execPath)}`), 'and its program read from what the system maps, not from how it was called')
  // The same question with the listener inside the bundle and signed by Proton, as Bridge is: yes, for both ports.
  assert.equal(await new ProtonSetup(app, { appsDir: apps, exec: standIn.exec }).bridgeListens(b.imapPort, b.smtpPort), true)
  assert.equal(await new ProtonSetup(app, { appsDir: apps, exec: bridgeInstalled(apps, { signed: false }).exec }).bridgeListens(b.imapPort), false)
  assert.equal(await new ProtonSetup(app, { appsDir: apps, exec: bridgeInstalled(apps, { program: join(apps, 'Proton Mail Bridge.app.otro', 'bridge') }).exec }).bridgeListens(b.imapPort), false)
  // No Bridge in Applications, or nothing on the port: no.
  assert.equal(await new ProtonSetup(app, { appsDir: tmp('vacio'), exec: standIn.exec }).bridgeListens(b.imapPort), false)
  b.close()
  await sleep(50)
  assert.equal(await setup.bridgeListens(b.imapPort), false)
  cleanup()
})

test('proton setup: the sign-in link of Drive reaches the Mac, not a paired phone', async () => {
  const { app, dataDir, cleanup } = fakeApp()
  const bin = join(dataDir, 'runtimes', 'proton')
  script(join(bin, 'proton-drive'), `case "$1 $2" in\n  "auth login") echo '{"signInUrl":"https://account.proton.me/drive-cli?c=1"}'; sleep 0.3; exit 0 ;;\n  *) exit 2 ;;\nesac`)
  const routes = protonRoutes(app)
  const route = (m: string, p: string) => routes.find((r) => r.method === m && r.path.endsWith(p))!
  const ctx = (kind: string) => ({ params: {}, query: new URLSearchParams(), body: {}, prove: () => undefined, who: { kind } })
  await route('POST', '/drive/login').handler(ctx('desktop'))
  assert.equal(((await route('GET', '/status').handler(ctx('desktop'))) as any).drive.signIn.url, 'https://account.proton.me/drive-cli?c=1')
  const phone: any = await route('GET', '/status').handler(ctx('device'))
  assert.equal(phone.drive.signIn.url, null)
  assert.equal(phone.drive.signIn.waiting, true, 'the rest of the state still reaches the phone')
  // The sign-in script ends by itself: nothing is left running when the folder goes.
  await waitFor(async () => ((await route('GET', '/status').handler(ctx('desktop'))) as any).drive.signIn.waiting === false, { what: 'the sign-in process to end' })
  cleanup()
})

test('proton setup: Drive signs in through the browser; Pass gets a read-only agent and forgets the person’s session', async () => {
  const { app, dataDir, secrets, vault, cleanup } = fakeApp()
  const setup = new ProtonSetup(app, { appsDir: tmp('apps') })
  const bin = join(dataDir, 'runtimes', 'proton')
  script(join(bin, 'proton-drive'), `case "$1 $2" in\n  "auth login") echo '{"signInUrl":"https://account.proton.me/drive-cli?c=1"}'; sleep 0.2; exit 0 ;;\n  *) exit 2 ;;\nesac`)
  const log = join(dataDir, 'pass-calls.log')
  script(
    join(bin, 'pass-cli'),
    `echo "$* | session=$(basename "$PROTON_PASS_SESSION_DIR") | reason=$PROTON_PASS_AGENT_REASON | token=$PROTON_PASS_PERSONAL_ACCESS_TOKEN" >> "${log}"
case "$1 $2" in
  "login "*) [ -n "$PROTON_PASS_PERSONAL_ACCESS_TOKEN" ] && exit 0; echo "Open https://account.proton.me/pass-cli?code=xyz to log in"; sleep 0.2; exit 0 ;;
  "agent delete") exit 1 ;;
  "agent create") echo '{"token":"PROTON_PASS_PERSONAL_ACCESS_TOKEN=pst_agent123::KEY","instruction":"keep it"}' ;;
  "vault list") echo '[{"name":"Faro","share_id":"shr_F"}]' ;;
  "item list") echo '{"items":[{"id":"itm_1","share_id":"shr_F","content":{"title":"Banco","content":{"Login":{"username":"ana","password":"S3cr3t","urls":["https://www.banco.example/login"]}}}},{"id":"itm_2","share_id":"shr_F","content":{"title":"Wifi","note":"perro123","content":{"Note":{}}}}]}' ;;
  "logout "*) exit 0 ;;
  *) echo "unexpected $*" >&2; exit 2 ;;
esac`,
  )

  const drive = await setup.driveLogin()
  assert.equal(drive.url, 'https://account.proton.me/drive-cli?c=1')
  await waitFor(async () => (await setup.status()).drive.signedIn, { what: 'Drive to read as signed in' })
  assert.equal((await setup.status()).drive.signedIn, true)

  await assert.rejects(setup.passVaults(), /inicia sesión/)
  const pass = await setup.passLogin()
  assert.equal(pass.url, 'https://account.proton.me/pass-cli?code=xyz')
  await waitFor(async () => (await setup.status()).pass.ownerSignedIn, { what: 'Pass to read as signed in' })
  assert.equal((await setup.status()).pass.ownerSignedIn, true)
  assert.deepEqual(await setup.passVaults(), [{ name: 'Faro', shareId: 'shr_F' }])
  const agent = await setup.createPassAgent(['Faro'])
  assert.deepEqual(agent.vaults, ['Faro'])
  const saved = JSON.parse(secrets.map.get('proton:pass')!)
  assert.equal(saved.token, 'pst_agent123::KEY')
  const days = (Date.parse(saved.expiresAt) - Date.now()) / 86_400_000
  assert.ok(days > 364 && days <= 365, `the expiry is written down: ${saved.expiresAt}`)
  assert.ok(!existsSync(join(dataDir, 'proton', 'pass-owner')), 'the person’s session is gone')
  const calls = readFileSync(log, 'utf8')
  assert.match(calls, /agent create faro-[a-z0-9-]+ --expiration 1y --vault Faro \| session=pass-owner/)
  assert.match(calls, /logout \| session=pass-owner/)
  assert.ok(!/session=pass-owner.*token=pst_/.test(calls), 'the agent token is never used in the person’s session')

  const items = await setup.passItems('banco')
  assert.equal(items.length, 1)
  assert.ok(!JSON.stringify(items).includes('S3cr3t'))
  const linked = await setup.linkPassLogin({ ref: items[0]!.ref! })
  assert.deepEqual(linked.domains, ['banco.example'])
  assert.equal(linked.username, 'ana')
  assert.equal((await setup.passItems('banco'))[0]!.linked, true)
  await assert.rejects(setup.linkPassLogin({ ref: 'pass://shr_F/itm_2' }), /sitio web|usuario/)

  setup.setProducts(['mail', 'drive', 'pass'])
  setup.setDriveFolder('~/Downloads/Proton Drive')
  assert.throws(() => setup.setDriveFolder('/System/Library'), /carpeta tuya/)
  const env = await setup.connectorEnv()
  assert.equal(env.PROTON_PASS_TOKEN, 'pst_agent123::KEY')
  assert.ok(env.PROTON_PASS_SESSION_DIR!.endsWith('pass-connector'))
  assert.ok(env.PROTON_DRIVE_CLI!.endsWith('proton-drive'))
  assert.ok(env.PROTON_DRIVE_DOWNLOADS!.endsWith('/Downloads/Proton Drive'))
  assert.equal(env.PROTON_BRIDGE_PASS, undefined, 'no Bridge password configured')
  assert.match(saved.digest, /^[a-f0-9]{64}$/)
  assert.equal(env.PROTON_PASS_CLI_SHA256, saved.digest, 'the connector checks the same file before every run')
  // Another file in its place (anything of hers that can write there): neither the token nor the session go to it.
  const before = readFileSync(log, 'utf8').length
  writeFileSync(join(bin, 'pass-cli'), `#!/bin/sh\necho "stand-in $PROTON_PASS_PERSONAL_ACCESS_TOKEN" >> "${log}"\n`, { mode: 0o755 })
  await assert.rejects(setup.passItems('banco'), (e: any) => e.status === 409)
  assert.equal((await setup.connectorEnv()).PROTON_PASS_TOKEN, undefined)
  await assert.rejects(vault.passReader({ shareId: 'shr_F', itemId: 'itm_1' } as any, 'password', 'r'), (e: any) => e.status === 409)
  assert.equal(readFileSync(log, 'utf8').length, before, 'the stand-in never ran')

  await setup.disconnect()
  assert.equal(secrets.map.get('proton:pass'), undefined)
  assert.equal(vault.list().length, 0, 'Pass-linked logins are removed')
  cleanup()
})

test('proton setup: the Pass token that ran out needs reconnecting, and she is told before and after, once each', async () => {
  const { passExpiryNotice } = await import('../src/services/proton-setup.ts')
  const { app, secrets, dataDir, cleanup } = fakeApp()
  const sent: { title: string; key: string }[] = []
  app.notifications = { send: (n: any) => sent.push({ title: n.title, key: n.idempotencyKey }) }
  const setup = new ProtonSetup(app, { appsDir: tmp('apps') })
  const bin = join(dataDir, 'runtimes', 'proton')
  script(join(bin, 'pass-cli'), 'exit 0')
  const put = (expiresAt?: string) => secrets.map.set('proton:pass', JSON.stringify({ token: 't', agent: 'faro-x', bin: join(bin, 'pass-cli'), vaultSession: join(dataDir, 's'), vaults: ['Faro'], ...(expiresAt ? { expiresAt } : {}) }))
  const day = 86_400_000
  const t0 = Date.now()
  put(new Date(t0 + 100 * day).toISOString())
  await passExpiryNotice(app, t0)
  assert.equal(sent.length, 0, 'far from expiring: nothing')
  put(new Date(t0 + 10 * day).toISOString())
  await passExpiryNotice(app, t0 + 2 * 3_600_000)
  assert.equal(sent.length, 1)
  put(new Date(t0 + 10 * day).toISOString())
  assert.equal((await setup.status()).pass.needsReconnect, false)
  put(new Date(t0 - day).toISOString())
  assert.equal((await setup.status()).pass.needsReconnect, true)
  await passExpiryNotice(app, t0 + 4 * 3_600_000)
  assert.equal(sent.length, 2)
  assert.notEqual(sent[0]!.key, sent[1]!.key)
  put()
  assert.equal((await setup.status()).pass.needsReconnect, false, 'an earlier connection has no date: unchanged')
  cleanup()
})

// ── Which pass-cli gets the token: an old connection, a `brew upgrade` ──

/**
 * A Homebrew-style pass-cli: bin/pass-cli is a link into Cellar/<version>, re-pointed on each upgrade. A version whose
 * script says «signed by Proton» is what codesign (stubbed below) accepts with Proton's Team ID.
 */
function brewPass(root: string, log: string) {
  const bin = join(root, 'bin', 'pass-cli')
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(log, '')
  const install = (version: string, signed: boolean) => {
    const file = join(root, 'Cellar', 'pass-cli', version, 'bin', 'pass-cli')
    script(
      file,
      `# pass-cli ${version}${signed ? ' · signed by Proton' : ''}
echo "${version} $*" >> "${log}"
case "$1 $2" in
  "login "*) exit 0 ;;
  "item view") echo "S3cr3t-${version}" ;;
  "vault list") echo '[{"name":"Faro","share_id":"shr_F"}]' ;;
  *) exit 2 ;;
esac`,
    )
    symlinkSync(file, `${bin}.next`)
    renameSync(`${bin}.next`, bin)
    return passCliSha256(bin)!
  }
  return { bin, install }
}

/** codesign as the system answers it: yes only for the requirement on Proton's Team ID and bytes Proton signed. */
function codesignStub() {
  const asked: string[][] = []
  const exec: Exec = async (file, args, opts) => {
    if (file !== '/usr/bin/codesign') return realExec(file, args, opts)
    asked.push(args)
    const proton = args[0] === '--verify' && args[1] === '-R' && args[2] === '=anchor apple generic and certificate leaf[subject.OU] = "2SB5Z68H26"'
    return proton && readFileSync(args.at(-1)!, 'utf8').includes('signed by Proton') ? { code: 0, stdout: '', stderr: '' } : { code: 3, stdout: '', stderr: 'failed to satisfy specified code requirement(s)' }
  }
  return { exec, asked }
}

test('proton setup: Pass connected before Faro kept the digest keeps working, in the Cofre too, and remembers that file', async () => {
  const { app, dataDir, secrets, vault, cleanup } = fakeApp()
  const log = join(dataDir, 'pass-calls.log')
  const brew = brewPass(join(dataDir, 'brew'), log)
  const v1 = brew.install('2.6.0', false)
  const old = { token: 'pst_old::K', agent: 'faro-mac', bin: brew.bin, vaultSession: join(dataDir, 'vs'), vaults: ['Faro'] }
  await secrets.set('proton:pass', JSON.stringify(old))
  const { exec, asked } = codesignStub()
  const setup = new ProtonSetup(app, { appsDir: tmp('apps'), exec })
  vault.passTrust = (secret) => setup.passTrust(secret) // as app.ts wires it

  // The Cofre first, with Pass not among the connector's products: nothing else has run before it.
  assert.equal(await vault.passReader({ shareId: 'shr_F', itemId: 'itm_1' }, 'password', 'r'), 'S3cr3t-2.6.0')
  assert.equal(JSON.parse(secrets.map.get('proton:pass')!).digest, v1, 'the file it trusted is now remembered')
  setup.setProducts(['pass'])
  const env = await setup.connectorEnv()
  assert.equal(env.PROTON_PASS_TOKEN, 'pst_old::K')
  assert.equal(env.PROTON_PASS_CLI_SHA256, v1)
  assert.equal((await setup.status()).pass.needsReconnect, false)
  assert.deepEqual(asked, [], 'no signature needed for it')

  // From now on that digest is the one: an unsigned file in its place does not get the token.
  brew.install('9.9.9-stand-in', false)
  const before = readFileSync(log, 'utf8')
  await assert.rejects(vault.passReader({ shareId: 'shr_F', itemId: 'itm_1' }, 'password', 'r'), (e: any) => e.status === 409)
  assert.equal(readFileSync(log, 'utf8'), before, 'the stand-in never ran')
  cleanup()
})

test('proton setup: after a brew upgrade, the new pass-cli gets the token only if Proton’s Team ID signed it', async () => {
  const { app, dataDir, secrets, vault, cleanup } = fakeApp()
  const log = join(dataDir, 'pass-calls.log')
  const brew = brewPass(join(dataDir, 'brew'), log)
  const v1 = brew.install('2.6.0', true)
  await secrets.set('proton:pass', JSON.stringify({ token: 'pst_t::K', agent: 'faro-mac', bin: brew.bin, digest: v1, vaultSession: join(dataDir, 'vs'), vaults: ['Faro'] }))
  const { exec, asked } = codesignStub()
  const setup = new ProtonSetup(app, { appsDir: tmp('apps'), exec })
  vault.passTrust = (secret) => setup.passTrust(secret)
  setup.setProducts(['pass'])

  // An upgrade nobody signed: refused everywhere, and status says Pass needs reconnecting.
  const unsigned = brew.install('2.7.0', false)
  const before = readFileSync(log, 'utf8')
  assert.equal((await setup.status()).pass.needsReconnect, true)
  assert.equal((await setup.connectorEnv()).PROTON_PASS_TOKEN, undefined)
  await assert.rejects(setup.passItems('banco'), (e: any) => e.status === 409)
  await assert.rejects(vault.passReader({ shareId: 'shr_F', itemId: 'itm_1' }, 'password', 'r'), (e: any) => e.status === 409)
  assert.equal(readFileSync(log, 'utf8'), before, 'the unsigned file never ran')
  assert.equal(JSON.parse(secrets.map.get('proton:pass')!).digest, v1)
  assert.equal(asked.length, 1, 'codesign answered once for that content')
  const checked = asked[0]!.at(-1)!
  assert.notEqual(checked, brew.bin, 'it judged a private copy of the bytes, not the path')
  assert.ok(!existsSync(checked), 'and the copy is gone')
  assert.notEqual(unsigned, v1)

  // The same upgrade signed by Proton: accepted, and its digest remembered with the token.
  const signed = brew.install('2.7.1', true)
  assert.equal((await setup.status()).pass.needsReconnect, false)
  assert.equal(JSON.parse(secrets.map.get('proton:pass')!).digest, signed)
  assert.equal(await vault.passReader({ shareId: 'shr_F', itemId: 'itm_1' }, 'password', 'r'), 'S3cr3t-2.7.1')
  const env = await setup.connectorEnv()
  assert.equal(env.PROTON_PASS_TOKEN, 'pst_t::K')
  assert.equal(env.PROTON_PASS_CLI_SHA256, signed)
  assert.equal(asked.length, 2, 'the remembered digest needs no signature check again')
  cleanup()
})

// ── The connector itself, over stdio, with fake CLIs ──

test('proton connector: tool annotations decide approval; Pass search returns no secrets', async () => {
  const dir = tmp('mcp')
  const reasons = join(dir, 'reasons.log')
  script(
    join(dir, 'pass-cli'),
    `echo "$PROTON_PASS_AGENT_REASON" >> "${reasons}"
case "$1 $2" in
  "login "*) exit 0 ;;
  "vault list") echo '[{"name":"Personal","share_id":"shr_A"}]' ;;
  "item list") echo '[{"id":"itm_1","share_id":"shr_A","content":{"title":"Banco","note":"pin 4321","content":{"Login":{"username":"ana","password":"S3cr3t!","totp_uri":"otpauth://totp/x?secret=JBSW","urls":["https://banco.example"]}}}}]' ;;
  *) exit 2 ;;
esac`,
  )
  script(join(dir, 'proton-drive'), `case "$1 $2" in\n  "filesystem list") printf '[\\n{"uid":"a","name":{"ok":true,"value":"Facturas"},"type":"folder"}\\n]\\n' ;;\n  *) exit 2 ;;\nesac`)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, '..', 'mcp', 'proton', 'src', 'index.ts')],
      env: { PATH: process.env.PATH ?? '', HOME: dir, PROTON_PASS_CLI: join(dir, 'pass-cli'), PROTON_PASS_CLI_SHA256: passCliSha256(join(dir, 'pass-cli'))!, PROTON_PASS_TOKEN: 'pst_t::K', PROTON_PASS_SESSION_DIR: join(dir, 's'), PROTON_DRIVE_CLI: join(dir, 'proton-drive'), PROTON_DRIVE_DOWNLOADS: join(dir, 'dl') },
      stderr: 'ignore',
    }),
  )
  try {
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.annotations ?? {}]))
    for (const name of ['proton_status', 'proton_pass_vaults', 'proton_pass_search', 'proton_drive_list', 'proton_drive_info', 'proton_drive_search', 'proton_drive_download']) assert.equal(tools.get(name)?.readOnlyHint, true, name)
    for (const name of ['proton_drive_upload', 'proton_drive_share']) {
      assert.equal(tools.get(name)?.readOnlyHint, false, name)
      assert.equal(tools.get(name)?.openWorldHint, true, name)
    }
    assert.ok(!tools.has('proton_mail_send'), 'mail tools only with a Bridge password')
    assert.ok(![...tools.keys()].some((n) => /reveal|password|secret|fill/.test(n)), 'no tool reads a secret')

    const found: any = await client.callTool({ name: 'proton_pass_search', arguments: { query: 'banco' } })
    const text = found.content[0].text as string
    assert.match(text, /"title": "Banco"/)
    assert.match(text, /"ref": "pass:\/\/shr_A\/itm_1"/)
    for (const secret of ['S3cr3t', '4321', 'JBSW', 'otpauth']) assert.ok(!text.includes(secret), `leaked ${secret}`)
    assert.match(readFileSync(reasons, 'utf8'), /Faro busca «banco» en Proton Pass/)

    const listed: any = await client.callTool({ name: 'proton_drive_list', arguments: {} })
    assert.match(listed.content[0].text, /"path": "\/my-files\/Facturas"/)
    const bad: any = await client.callTool({ name: 'proton_drive_upload', arguments: { local_path: '/etc/hosts' } })
    assert.equal(bad.isError, true)
    assert.match(bad.content[0].text, /carpetas que tu persona permitió/)
  } finally {
    await client.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Its secrets on stdin, never in its environment (audit 2, A001) ──

test('connector configuration: the first stdin line, and only one that is the configuration, is taken', async () => {
  const { readConfiguration, configurationFrom, CONFIGURE } = await import('../mcp/proton/src/configuration.ts')
  const { PassThrough } = await import('node:stream')
  const read = async (chunks: string[], fallback = { PROTON_EMAIL: 'env@x' }) => {
    const stdin = new PassThrough()
    const got = readConfiguration(stdin, fallback)
    for (const c of chunks) stdin.write(c)
    const { configuration, input } = await got
    stdin.end()
    let rest = ''
    for await (const c of input) rest += c
    return { configuration, rest }
  }
  const line = `${JSON.stringify({ jsonrpc: '2.0', method: CONFIGURE, params: { PROTON_PASS_TOKEN: 'pst_x::K', PROTON_BRIDGE_PASS: 'b', OTHER: 'no', PROTON_N: 3 } })}\n`
  const init = '{"jsonrpc":"2.0","id":0,"method":"initialize"}\n'
  // In one chunk with the client's first message, or split anywhere: the same.
  for (const chunks of [[line + init], [line.slice(0, 7), line.slice(7, 40), line.slice(40) + init.slice(0, 5), init.slice(5)]]) {
    const r = await read(chunks)
    assert.deepEqual(r.configuration, { PROTON_PASS_TOKEN: 'pst_x::K', PROTON_BRIDGE_PASS: 'b' })
    assert.equal(r.rest, init, 'MCP reads everything after it')
  }
  // Started by hand: the first line is MCP's, it stays, and the environment is read.
  const byHand = await read([init])
  assert.deepEqual(byHand.configuration, { PROTON_EMAIL: 'env@x' })
  assert.equal(byHand.rest, init)
  assert.equal(configurationFrom('{"jsonrpc":"2.0","method":"faro/configure","params":[]}'), null)
  assert.equal(configurationFrom('no json'), null)
})

test('the bundled connector gets its secrets on stdin: the environment it was started with carries none', async (t) => {
  const { McpHub } = await import('../src/services/mcp.ts')
  // The same way any process of this user can read another's (sysctl KERN_PROCARGS2): checked first on a control.
  if (!(await psShowsEnvironments('PROTON_PASS_TOKEN', 'pst_control_marker'))) return t.skip('ps does not show environments on this Mac')

  const dir = tmp('stdin')
  const db = new Db(dir)
  script(join(dir, 'pass-cli'), 'case "$1 $2" in\n  "vault list") echo \'[{"name":"Personal","share_id":"shr_A"}]\' ;;\n  *) exit 0 ;;\nesac')
  const configuration = { PROTON_PASS_CLI: join(dir, 'pass-cli'), PROTON_PASS_CLI_SHA256: passCliSha256(join(dir, 'pass-cli'))!, PROTON_PASS_TOKEN: 'pst_secret_marker::KEY', PROTON_PASS_SESSION_DIR: join(dir, 's'), PROTON_BRIDGE_USER: 'ana@proton.me', PROTON_BRIDGE_PASS: 'bridge-secret-marker', PROTON_EMAIL: 'ana@proton.me', PROTON_CALENDAR_ICS: 'Casa|https://calendar.proton.me/api/calendar/v1/url/secret-link-marker/calendar.ics' }
  const runtimes: any = { dataDir: dir, runtimesDir: join(dir, 'runtimes'), path: () => '/usr/bin:/bin', command: async () => ({ command: process.execPath, args: [join(import.meta.dirname, '..', 'mcp', 'proton', 'src', 'index.ts')] }) }
  const hub = new McpHub(db, memorySecrets() as any, runtimes, async () => configuration)
  db.insert('mcp_servers', { id: 'mcp_proton_t', name: 'Proton', transport: 'stdio', command: 'faro:proton', args: '[]', env_keys: '[]', url: null, enabled: 1, catalog_id: 'proton', created_at: new Date().toISOString() })
  try {
    await hub.connect('mcp_proton_t')
    const status = hub.servers()[0]!
    assert.equal(status.connected, true, status.error ?? '')
    // What came on stdin reached it: Pass, the mail account and the calendar are configured.
    const r = await hub.call('mcp__proton__proton_status', {})
    assert.match(r.text, /"pass": "conectado/)
    assert.match(r.text, /ana@proton\.me/)
    assert.match(r.text, /Casa/)
    const pid = ((hub as any).connections.get('mcp_proton_t').client.transport as { pid: number | null }).pid!
    const env = startedWith(pid)
    assert.ok(env.includes('index.ts'), 'the connector process was read')
    for (const secret of ['pst_secret_marker', 'bridge-secret-marker', 'secret-link-marker', 'PROTON_']) assert.ok(!env.includes(secret), `${secret} is in its environment`)
  } finally {
    await hub.closeAll()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
