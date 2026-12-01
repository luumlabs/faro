import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ICAL from 'ical.js'
import { Db } from '../src/db.ts'
import { Vault, PASS_BRAND } from '../src/services/vault.ts'
import { MCP_CATALOG } from '../src/services/mcp-catalog.ts'
import {
  PROTON_CATALOG_ENTRY,
  PROTON_MANIFEST,
  ProtonInstaller,
  cliAsset,
  digest,
  normalizeCalendarLinks,
  parseCodesign,
  parseSpctl,
  plistString,
  signInUrlIn,
  verifyDigest,
  type Manifest,
} from '../src/services/proton-setup.ts'
import type { Exec, ExecResult } from '../mcp/proton/src/cli.ts'
import { redact } from '../mcp/proton/src/cli.ts'
import { PassCli, agentReason, cleanUrl, parseAgentToken, parseItemList, parseVaultList, passItemMeta } from '../mcp/proton/src/pass.ts'
import { fileSha256, sealedCopy } from '../mcp/proton/src/file-hash.ts'
import { DriveCli, drivePath, insideAllowed, normalizeNode } from '../mcp/proton/src/drive.ts'
import { buildInvite, escapeText, fold, parseAttendees } from '../mcp/proton/src/invite.ts'
import { bridgeConfig, tlsFor } from '../mcp/proton/src/mail.ts'

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `faro-proton-${p}-`))
const ok = (stdout = '', stderr = ''): ExecResult => ({ code: 0, stdout, stderr })
const PROTON = 'Developer ID Application: Proton AG (2SB5Z68H26)'

function fakeFetch(body: Buffer, url = 'https://proton.me/download/x') {
  return async () =>
    ({
      ok: true,
      status: 200,
      url,
      headers: new Headers({ 'content-length': String(body.length) }),
      body: (async function* () {
        for (let i = 0; i < body.length; i += 1000) yield body.subarray(i, i + 1000)
      })(),
    }) as unknown as Response
}

function manifestFor(data: Buffer): Manifest {
  const m = structuredClone(PROTON_MANIFEST)
  m.pass.assets.arm64 = { url: 'https://proton.me/download/pass-cli/2.6.0/pass-cli-macos-aarch64', algo: 'sha256', hash: digest(data, 'sha256') }
  m.drive.assets.arm64 = { url: 'https://proton.me/download/drive/cli/0.9.0/darwin-arm64/proton-drive', algo: 'sha512', hash: digest(data, 'sha512') }
  m.bridge.sha256 = digest(data, 'sha256')
  return m
}

// ── Verification helpers ──

test('proton: hashes are compared exactly, per algorithm and length', () => {
  const data = Buffer.from('proton')
  assert.ok(verifyDigest(data, 'sha256', digest(data, 'sha256').toUpperCase()))
  assert.ok(verifyDigest(data, 'sha512', digest(data, 'sha512')))
  assert.ok(!verifyDigest(data, 'sha512', digest(data, 'sha256')), 'a sha256 is not a sha512')
  assert.ok(!verifyDigest(Buffer.from('protom'), 'sha256', digest(data, 'sha256')))
  assert.ok(!verifyDigest(data, 'sha256', ''))
  assert.equal(cliAsset('drive', 'arm64').url, 'https://proton.me/download/drive/cli/0.9.0/darwin-arm64/proton-drive')
  assert.equal(cliAsset('pass', 'x64').algo, 'sha256')
  assert.throws(() => cliAsset('pass', 'ppc'), /procesador/)
  for (const a of Object.values(PROTON_MANIFEST.pass.assets)) assert.match(a.hash, /^[a-f0-9]{64}$/)
  for (const a of Object.values(PROTON_MANIFEST.drive.assets)) assert.match(a.hash, /^[a-f0-9]{128}$/)
  assert.match(PROTON_MANIFEST.bridge.sha256, /^[a-f0-9]{64}$/)
})

test('proton: Gatekeeper, codesign and Info.plist output is parsed', () => {
  const gk = parseSpctl(`/Applications/Proton Mail Bridge.app: accepted\nsource=Notarized Developer ID\norigin=${PROTON}\n`)
  assert.deepEqual(gk, { accepted: true, source: 'Notarized Developer ID', origin: PROTON, team: '2SB5Z68H26' })
  const rejected = parseSpctl('/tmp/X.app: rejected\nsource=no usable signature\n')
  assert.equal(rejected.accepted, false)
  assert.equal(rejected.team, null)
  const cs = parseCodesign(`Executable=/x\nIdentifier=com.protonmail.bridge\nAuthority=${PROTON}\nAuthority=Apple Root CA\nTeamIdentifier=2SB5Z68H26\n`)
  assert.equal(cs.team, '2SB5Z68H26')
  assert.equal(cs.identifier, 'com.protonmail.bridge')
  assert.equal(parseCodesign('Identifier=pass-cli\nSignature=adhoc\nTeamIdentifier=not set\n').team, null)
  const plist = '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.protonmail.bridge</string>\n<key>CFBundleShortVersionString</key>\n<string>3.27.1</string></dict></plist>'
  assert.equal(plistString(plist, 'CFBundleShortVersionString'), '3.27.1')
  assert.equal(plistString(plist, 'Nope'), null)
})

test('proton: only proton.me sign-in links are opened', () => {
  assert.equal(signInUrlIn('{"signInUrl":"https://account.proton.me/authorize?x=1"}\n'), 'https://account.proton.me/authorize?x=1')
  assert.equal(signInUrlIn('Open this URL to log in:\n  https://account.proton.me/pass-cli?code=ab\n'), 'https://account.proton.me/pass-cli?code=ab')
  assert.equal(signInUrlIn('{"signInUrl":"https://evil.example/proton.me"}\nhttps://proton.me.evil.example/x'), null)
  assert.equal(signInUrlIn('http://account.proton.me/x'), null)
})

test('proton: calendar links must be Proton full-view links', () => {
  const ok = normalizeCalendarLinks([{ name: 'Trabajo, casa|x', url: ' https://calendar.proton.me/api/calendar/v1/url/abc/calendar.ics?CacheKey=1&PassphraseKey=k ' }, { url: '' }])
  assert.equal(ok.length, 1)
  assert.equal(ok[0]!.name, 'Trabajo casa x')
  assert.throws(() => normalizeCalendarLinks([{ url: 'https://calendar.google.com/x.ics' }]), /calendar\.proton\.me/)
  assert.throws(() => normalizeCalendarLinks([{ url: 'http://calendar.proton.me/x' }]), /calendar\.proton\.me/)
  assert.throws(() => normalizeCalendarLinks([{ url: 'no es un enlace' }]), /enlace/)
})

// ── Installer (network and system tools mocked) ──

test('proton installer: a CLI is installed only after its hash, signature and smoke test pass', async () => {
  const dir = tmp('cli')
  const data = Buffer.from('#!/bin/sh\necho pass-cli 2.6.0\n')
  const calls: string[] = []
  const events: string[] = []
  const exec: Exec = async (file, args) => {
    calls.push(`${file.split('/').pop()} ${args.join(' ')}`)
    if (file === '/usr/bin/codesign') return { code: 0, stdout: '', stderr: 'Identifier=pass-cli\nSignature=adhoc\nTeamIdentifier=not set\n' }
    return ok('pass-cli 2.6.0\n')
  }
  const inst = new ProtonInstaller({ dir, arch: 'arm64', manifest: manifestFor(data), fetch: fakeFetch(data), exec, publish: (s) => events.push(s.phase) })
  const done = await inst.install('pass')
  assert.equal(done.phase, 'done', done.message)
  assert.equal(done.version, '2.6.0')
  assert.ok(existsSync(inst.cliPath('pass')))
  assert.equal(statSync(inst.cliPath('pass')).mode & 0o111, 0o111, 'executable')
  assert.ok(!existsSync(join(dir, '.staging', 'pass-cli')), 'staging cleaned')
  assert.deepEqual(calls, [`codesign -dv --verbose=4 ${join(dir, '.staging', 'pass-cli')}`, 'pass-cli --version'])
  assert.ok(events.includes('download') && events.includes('verify') && events.at(-1) === 'done')
  rmSync(dir, { recursive: true, force: true })
})

test('proton installer: a tampered download or a foreign signature installs nothing', async () => {
  const dir = tmp('bad')
  const good = Buffer.from('official')
  const inst = new ProtonInstaller({ dir, arch: 'arm64', manifest: manifestFor(good), fetch: fakeFetch(Buffer.from('tampered')), exec: async () => ok() })
  const bad = await inst.install('drive')
  assert.equal(bad.phase, 'error')
  assert.match(bad.message, /no coincide con la huella/)
  assert.ok(!existsSync(inst.cliPath('drive')))

  const foreign = new ProtonInstaller({
    dir,
    arch: 'arm64',
    manifest: manifestFor(good),
    fetch: fakeFetch(good),
    exec: async (file) => (file === '/usr/bin/codesign' ? { code: 0, stdout: '', stderr: 'TeamIdentifier=ABCDE12345\n' } : ok('0.9.0')),
  })
  const r = await foreign.install('drive')
  assert.equal(r.phase, 'error')
  assert.match(r.message, /otro desarrollador/)
  assert.ok(!existsSync(foreign.cliPath('drive')))

  const elsewhere = new ProtonInstaller({ dir, arch: 'arm64', manifest: manifestFor(good), fetch: fakeFetch(good, 'https://downloads.example.com/x'), exec: async () => ok() })
  assert.match((await elsewhere.install('pass')).message, /no es de Proton/)
  rmSync(dir, { recursive: true, force: true })
})

/** hdiutil, codesign, spctl, ditto and plutil simulated against a fake app bundle. */
function bridgeSystem(opts: { team?: string; notarized?: boolean } = {}) {
  const team = opts.team ?? '2SB5Z68H26'
  const calls: string[] = []
  const exec: Exec = async (file, args) => {
    const tool = file.split('/').pop()!
    calls.push(`${tool} ${args[0]}`)
    if (tool === 'hdiutil' && args[0] === 'attach') {
      const mount = args[args.indexOf('-mountpoint') + 1]!
      mkdirSync(join(mount, 'Proton Mail Bridge.app', 'Contents'), { recursive: true })
      writeFileSync(join(mount, 'Proton Mail Bridge.app', 'Contents', 'Info.plist'), '<plist/>')
      return ok()
    }
    if (tool === 'hdiutil') return ok()
    if (tool === 'ditto') {
      cpSync(args[0]!, args[1]!, { recursive: true })
      return ok()
    }
    if (tool === 'codesign' && args[0] === '--verify') return ok()
    if (tool === 'codesign') return { code: 0, stdout: '', stderr: `Identifier=com.protonmail.bridge\nAuthority=Developer ID Application: Proton AG (${team})\nTeamIdentifier=${team}\n` }
    if (tool === 'spctl') return { code: 0, stdout: '', stderr: `${args.at(-1)}: accepted\nsource=${opts.notarized === false ? 'Developer ID' : 'Notarized Developer ID'}\norigin=Developer ID Application: Proton AG (${team})\n` }
    if (tool === 'plutil') return ok('3.27.1\n')
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  return { exec, calls }
}

test('proton installer: Bridge is verified, then copied to Applications only after the person confirms', async () => {
  const dir = tmp('bridge')
  const apps = tmp('apps')
  const dmg = Buffer.from('dmg bytes')
  const sys = bridgeSystem()
  const inst = new ProtonInstaller({ dir, appsDir: apps, arch: 'arm64', manifest: manifestFor(dmg), fetch: fakeFetch(dmg, 'https://release-assets.githubusercontent.com/x'), exec: sys.exec })
  await assert.rejects(inst.confirmBridge(), /Primero/)
  const ready = await inst.install('bridge')
  assert.equal(ready.phase, 'ready', ready.message)
  assert.match(ready.message, /Proton AG/)
  assert.ok(!existsSync(join(apps, 'Proton Mail Bridge.app')), 'nothing in Applications before the click')
  assert.ok(sys.calls.includes('hdiutil detach'), 'the installer is unmounted')
  assert.ok(!existsSync(join(dir, '.staging', 'Bridge-Installer.dmg')), 'the DMG is removed')
  const done = await inst.confirmBridge()
  assert.equal(done.phase, 'done')
  assert.ok(existsSync(join(apps, 'Proton Mail Bridge.app', 'Contents', 'Info.plist')))
  await assert.rejects(inst.confirmBridge(), /Primero|Ya hay/)
  rmSync(dir, { recursive: true, force: true })
  rmSync(apps, { recursive: true, force: true })
})

test('proton installer: Bridge signed by someone else, or not notarized, is refused', async () => {
  for (const opts of [{ team: 'ZZZZZ99999' }, { notarized: false }]) {
    const dir = tmp('bridge-bad')
    const apps = tmp('apps-bad')
    const dmg = Buffer.from('dmg')
    const inst = new ProtonInstaller({ dir, appsDir: apps, arch: 'arm64', manifest: manifestFor(dmg), fetch: fakeFetch(dmg, 'https://github.com/x'), exec: bridgeSystem(opts).exec })
    const r = await inst.install('bridge')
    assert.equal(r.phase, 'error')
    assert.match(r.message, /no por Proton|notarizada/)
    await assert.rejects(inst.confirmBridge(), /Primero/)
    assert.ok(!existsSync(join(apps, 'Proton Mail Bridge.app')))
    rmSync(dir, { recursive: true, force: true })
    rmSync(apps, { recursive: true, force: true })
  }
})

// ── Pass: metadata only ──

const PASS_ITEMS = JSON.stringify({
  items: [
    {
      id: 'itm_1',
      share_id: 'shr_A',
      vault_id: 'v1',
      content: {
        title: 'Banco',
        note: 'PIN del cajero 4321',
        item_uuid: 'u',
        content: { Login: { email: 'ana@proton.me', username: 'ana', password: 'S3cr3t!Pass', urls: ['https://banco.example/login?token=abc', 'javascript:alert(1)'], totp_uri: 'otpauth://totp/x?secret=JBSWY3DP', passkeys: [{ key: 'k' }] } },
        extra_fields: [{ name: 'Respuesta', content: { Hidden: 'mi perro' } }],
      },
    },
    { id: 'itm_2', share_id: 'shr_A', content: { title: 'Visa', content: { CreditCard: { cardholder_name: 'Ana', number: '4111111111111111', verification_number: '123', pin: '0000' } } } },
    { id: 'itm_3', share_id: 'shr_A', content: { title: 'Nota', note: 'clave wifi: perro123', content: { Note: {} } } },
  ],
})

test('proton pass: items are rebuilt from metadata; no password, code, note or card leaves', () => {
  const items = parseItemList(PASS_ITEMS, { name: 'Personal', shareId: 'shr_A' })
  assert.equal(items.length, 3)
  const [login, card, note] = items
  assert.deepEqual(login, { ref: 'pass://shr_A/itm_1', shareId: 'shr_A', itemId: 'itm_1', vault: 'Personal', title: 'Banco', type: 'login', username: 'ana', urls: ['https://banco.example/login'] })
  assert.equal(card!.type, 'creditcard')
  assert.equal(card!.username, null)
  assert.equal(note!.type, 'note')
  const out = JSON.stringify(items)
  for (const secret of ['S3cr3t', 'JBSWY3DP', '4321', 'perro', '4111', '0000', 'token=abc', 'otpauth']) assert.ok(!out.includes(secret), `leaked ${secret}`)
  // A flat, unknown shape still yields only whitelisted fields.
  const flat = passItemMeta({ id: 'i', title: 'X', type: 'login', username: 'u', password: 'p4ss', urls: ['x.com'], secret: 'zz' })!
  assert.deepEqual(Object.keys(flat).sort(), ['itemId', 'ref', 'shareId', 'title', 'type', 'urls', 'username', 'vault'])
  assert.ok(!JSON.stringify(flat).includes('p4ss'))
  assert.equal(cleanUrl('https://u:p@site.com/a?b=c'), 'https://site.com')
  assert.deepEqual(parseVaultList('[{"name":"Personal","share_id":"shr_A"},{"content":{"name":"Faro"},"shareId":"shr_B"}]'), [
    { name: 'Personal', shareId: 'shr_A' },
    { name: 'Faro', shareId: 'shr_B' },
  ])
})

test('proton pass: agent token, reason and retries', async () => {
  assert.equal(parseAgentToken('{"token":"PROTON_PASS_PERSONAL_ACCESS_TOKEN=pst_abc123::KEYxyz=","instruction":"save it"}'), 'pst_abc123::KEYxyz=')
  assert.equal(parseAgentToken('Agent created\nexport PROTON_PASS_PERSONAL_ACCESS_TOKEN=pst_q::K'), 'pst_q::K')
  assert.throws(() => parseAgentToken('{"token":"nope"}'), /token/)
  assert.equal(agentReason(''), 'Faro')
  assert.equal(agentReason('x'.repeat(400)).length, 300)
  assert.equal(agentReason('a\n\nb'), 'a b')
  assert.equal(redact('fail pst_abc::KEY= and hunter2', ['hunter2']), 'fail pst_[oculto] and [oculto]')

  const seen: { args: string[]; reason?: string; token?: string }[] = []
  let loggedIn = false
  const exec: Exec = async (_f, args, o) => {
    seen.push({ args, reason: o?.env?.PROTON_PASS_AGENT_REASON, token: o?.env?.PROTON_PASS_PERSONAL_ACCESS_TOKEN })
    if (args[0] === 'login') return (loggedIn = true), ok()
    if (!loggedIn) return { code: 1, stdout: '', stderr: 'You need to login first' }
    if (args[0] === 'item' && args[1] === 'view') return { code: 1, stdout: 'S3cr3t!Pass', stderr: 'boom' }
    return ok('[{"name":"Personal","share_id":"shr_A"}]')
  }
  const cli = new PassCli({ bin: '/x/pass-cli', token: 'pst_tok::K', sessionDir: join(tmp('pass'), 's'), exec })
  assert.deepEqual(await cli.vaults('Faro mira'), [{ name: 'Personal', shareId: 'shr_A' }])
  assert.deepEqual(
    seen.map((s) => s.args[0]),
    ['vault', 'login', 'vault'],
  )
  assert.equal(seen[1]!.token, 'pst_tok::K', 'the token goes only to login')
  assert.equal(seen[2]!.token, undefined)
  assert.equal(seen[2]!.reason, 'Faro mira')
  await assert.rejects(cli.run(['item', 'view', 'pass://a/b/password'], 'r', { secretOutput: true }), (e: any) => !String(e.message).includes('S3cr3t') && /boom/.test(e.message))
})

// ── The hash a program must have before it gets a secret ──

const sha = (text: string) => digest(Buffer.from(text), 'sha256')

test('file hash: a FIFO or a device at the path is refused at once, never read', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('fifo')
  const fifo = join(dir, 'pass-cli')
  execFileSync('/usr/bin/mkfifo', [fifo])
  symlinkSync('/dev/zero', join(dir, 'zero'))
  writeFileSync(join(dir, 'big'), Buffer.alloc(2048))
  // In a child: a read that waits for a writer would stop the whole process, and with it any timer of this test.
  const code = `import { fileSha256 } from ${JSON.stringify(join(import.meta.dirname, '..', 'mcp', 'proton', 'src', 'file-hash.ts'))}
    const [fifo, zero, big] = process.argv.slice(1)
    console.log(JSON.stringify([fileSha256(fifo, 1 << 20), fileSha256(zero, 1 << 20), fileSha256(big, 1024), fileSha256(big, 4096) !== null]))`
  const out = await new Promise<string>((resolve, reject) =>
    execFile(process.execPath, ['--input-type=module', '-e', code, fifo, join(dir, 'zero'), join(dir, 'big')], { timeout: 5_000 }, (e, stdout) => (e ? reject(e) : resolve(stdout))),
  )
  assert.deepEqual(JSON.parse(out), [null, null, null, true], 'FIFO, device and an oversized file: null, without waiting')
  rmSync(dir, { recursive: true, force: true })
})

test('file hash: a path that flips while it is hashed never pairs one file with the digest of the other', (t) => {
  const dir = tmp('swap')
  const [a, b] = [join(dir, 'a'), join(dir, 'b')]
  writeFileSync(a, 'genuine pass-cli')
  writeFileSync(b, 'stand-in pass-cl')
  const when = statSync(a)
  utimesSync(b, when.atime, when.mtime)
  const bin = join(dir, 'pass-cli')
  // Put in place the way a loop flipping it would: a new link renamed over the old one, the files never moved.
  const point = (to: string) => (symlinkSync(to, join(dir, 'next')), renameSync(join(dir, 'next'), bin))
  point(b)
  // The race made certain: every look at a file and every read flips the path, so anything learnt about the path (its
  // identity, its bytes) belongs to the other file by the next step. Only what comes from one descriptor stays paired.
  // Flipped once per outer call: fs's own nested calls (readFileSync reads with readSync) would cancel out in pairs.
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs')
  let depth = 0
  for (const name of ['statSync', 'lstatSync', 'fstatSync', 'readSync', 'readFileSync'] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown
    t.mock.method(fs, name, (...args: unknown[]) => {
      depth++
      try {
        return real(...args)
      } finally {
        if (--depth === 0) point(readlinkSync(bin) === a ? b : a)
      }
    })
  }
  // The named imports of file-hash.ts are bound to node:fs's exports, which follow the mocks only once synced.
  syncBuiltinESMExports()
  let first: string | null
  try {
    first = fileSha256(bin, 1 << 20)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(first, sha('stand-in pass-cl'), 'the bytes of the file that was opened')
  point(a)
  assert.equal(fileSha256(bin, 1 << 20), sha('genuine pass-cli'), 'not the digest remembered for the other file')
  point(b)
  assert.equal(fileSha256(bin, 1 << 20), sha('stand-in pass-cl'), 'nor the other way round')
  // And a plain file renamed over the path (another inode, same size).
  writeFileSync(join(dir, 'c'), 'genuine pass-cli')
  renameSync(join(dir, 'c'), bin)
  assert.equal(fileSha256(bin, 1 << 20), sha('genuine pass-cli'))
  rmSync(dir, { recursive: true, force: true })
})

test('file hash: a sealed copy says whether it is still the bytes that were hashed', () => {
  const dir = tmp('copy')
  writeFileSync(join(dir, 'src'), 'pass-cli 2.7.0')
  const copy = sealedCopy(join(dir, 'src'), join(dir, 'copy'), 1 << 20)!
  assert.equal(copy.digest, sha('pass-cli 2.7.0'))
  assert.equal(copy.intact(), true)
  writeFileSync(join(dir, 'copy'), 'stand-in 2.7.0')
  assert.equal(copy.intact(), false, 'written over')
  copy.close()
  const again = sealedCopy(join(dir, 'src'), join(dir, 'copy2'), 1 << 20)!
  writeFileSync(join(dir, 'other'), 'pass-cli 2.7.0')
  renameSync(join(dir, 'other'), join(dir, 'copy2'))
  assert.equal(again.intact(), false, 'replaced, even with the same bytes')
  again.close()
  assert.equal(sealedCopy(join(dir, 'src'), join(dir, 'copy2'), 1 << 20), null, 'never over an existing file')
  rmSync(dir, { recursive: true, force: true })
})

// ── Drive ──

test('proton drive: paths, nodes and the folders it may touch', async () => {
  assert.equal(drivePath(''), '/my-files')
  assert.equal(drivePath('Facturas/2026'), '/my-files/Facturas/2026')
  assert.equal(drivePath('/shared-with-me/x'), '/shared-with-me/x')
  assert.throws(() => drivePath('/my-files/../trash'), /no es válida/)
  assert.throws(() => drivePath('/etc/passwd'), /empiezan/)
  const n = normalizeNode({ uid: 'u1', name: { ok: true, value: 'informe.pdf' }, type: 'file', isShared: true, activeRevision: { claimedSize: 1234, creationTime: '2026-10-01T10:00:00.000Z' } }, '/my-files')
  assert.deepEqual(n, { name: 'informe.pdf', type: 'file', path: '/my-files/informe.pdf', size: 1234, modified: '2026-10-01T10:00:00.000Z', shared: true })
  assert.equal(normalizeNode({ uid: 'u2', name: { ok: false, error: { name: 'x' } }, type: 'folder' }).name, 'x')

  const home = tmp('drive')
  const allowed = join(home, 'Documents')
  const secret = join(home, '.ssh')
  mkdirSync(allowed)
  mkdirSync(secret)
  writeFileSync(join(allowed, 'a.txt'), 'a')
  writeFileSync(join(secret, 'id_ed25519'), 'k')
  symlinkSync(join(secret, 'id_ed25519'), join(allowed, 'sneaky'))
  assert.ok(insideAllowed(join(allowed, 'a.txt'), [allowed]))
  assert.ok(!insideAllowed(join(secret, 'id_ed25519'), [allowed]))
  assert.ok(!insideAllowed(join(allowed, 'sneaky'), [allowed]), 'symlinks are resolved')
  assert.ok(!insideAllowed(`${allowed}-evil/a.txt`, [allowed]))

  const calls: string[][] = []
  const exec: Exec = async (_f, args) => {
    calls.push(args)
    if (args[1] === 'info') return ok(JSON.stringify({ uid: 'f', name: { ok: true, value: args[2]!.split('/').pop() }, type: args[2]!.endsWith('/Fotos') ? 'folder' : 'file' }))
    return ok('{"ok":true}')
  }
  const drive = new DriveCli({ bin: '/x/proton-drive', downloads: join(home, 'Bajadas'), uploadDirs: [allowed], exec })
  await assert.rejects(drive.upload(join(secret, 'id_ed25519'), '/my-files'), /carpetas que tu persona permitió/)
  await assert.rejects(drive.upload(join(allowed, 'sneaky')), /carpetas que tu persona permitió/)
  await drive.upload(join(allowed, 'a.txt'), 'Subidas')
  assert.deepEqual(calls.at(-1), ['filesystem', 'upload', join(allowed, 'a.txt'), '/my-files/Subidas', '--file-conflict-strategy', 'rename', '--json'])
  await assert.rejects(drive.download('/my-files/Fotos'), /uno en uno/)
  const d = await drive.download('/my-files/informe.pdf')
  assert.equal(d.saved_to, join(home, 'Bajadas'))
  assert.deepEqual(calls.at(-1), ['filesystem', 'download', '/my-files/informe.pdf', join(home, 'Bajadas'), '--file-conflict-strategy', 'rename', '--json'])
  await assert.rejects(drive.share('/my-files/a', 'no-es-correo', 'viewer'), /correo/)
  await assert.rejects(drive.share('/my-files/a', 'x@y.com', 'admin' as any), /viewer o editor/)
  await drive.share('/my-files/a', 'Luis@Example.com')
  assert.deepEqual(calls.at(-1), ['sharing', 'invite', '/my-files/a', '--user', 'luis@example.com', '--role', 'viewer', '--json'])
  rmSync(home, { recursive: true, force: true })
})

// ── Calendar invitations ──

test('proton invite: a valid iMIP REQUEST that calendars can read', () => {
  const inv = buildInvite({
    title: 'Café, plan; y más',
    start: '2026-11-20T10:00:00-05:00',
    attendees: 'Luis <LUIS@example.com>, ana@proton.me, luis@example.com',
    organizer: 'yo@proton.me',
    location: 'Lima',
    description: 'Línea 1\nLínea 2 ' + 'é'.repeat(80),
    now: new Date('2026-11-02T12:00:00Z'),
    uid: 'fixed@faro.local',
  })
  assert.deepEqual(inv.attendees, ['luis@example.com', 'ana@proton.me'])
  assert.equal(inv.start, '2026-11-20T15:00:00.000Z')
  assert.equal(inv.end, '2026-11-20T16:00:00.000Z')
  for (const line of inv.ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`)
  const cal = new ICAL.Component(ICAL.parse(inv.ics))
  assert.equal(cal.getFirstPropertyValue('method'), 'REQUEST')
  const ev = new ICAL.Event(cal.getFirstSubcomponent('vevent')!)
  assert.equal(ev.summary, 'Café, plan; y más')
  assert.equal(ev.uid, 'fixed@faro.local')
  assert.equal(ev.startDate.toJSDate().toISOString(), '2026-11-20T15:00:00.000Z')
  assert.ok(ev.description.startsWith('Línea 1\nLínea 2 éé'))
  assert.deepEqual(ev.attendees.map((a) => a.getFirstValue()), ['mailto:luis@example.com', 'mailto:ana@proton.me'])
  assert.equal(ev.organizer, 'mailto:yo@proton.me')

  const day = buildInvite({ title: 'Viaje', start: '2026-12-24', allDay: true, attendees: ['a@b.co'], organizer: 'yo@proton.me' })
  assert.match(day.ics, /DTSTART;VALUE=DATE:20261224\r\nDTEND;VALUE=DATE:20261225/)
  assert.throws(() => buildInvite({ title: 'x', start: '2026-11-20T10:00:00', attendees: 'a@b.co', organizer: 'yo@proton.me' }), /zona horaria/)
  assert.throws(() => buildInvite({ title: 'x', start: '2026-11-20T10:00:00Z', end: '2026-11-20T09:00:00Z', attendees: 'a@b.co', organizer: 'yo@proton.me' }), /después/)
  assert.throws(() => parseAttendees('ana@'), /no parece un correo/)
  assert.equal(escapeText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne')
  assert.equal(fold('x'.repeat(80)), `${'x'.repeat(75)}\r\n ${'x'.repeat(5)}`)
})

test('proton mail: the pinned certificate replaces relaxed loopback TLS', () => {
  const pinned = bridgeConfig({ PROTON_BRIDGE_USER: 'a@proton.me', PROTON_BRIDGE_PASS: 'p', PROTON_BRIDGE_CERT_PEM: '-----BEGIN CERTIFICATE-----\\nX\\n-----END CERTIFICATE-----', PROTON_BRIDGE_CERT_SHA256: 'AA:BB' })!
  assert.equal(pinned.pin!.pem, '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----')
  const opts = tlsFor(pinned) as any
  assert.equal(opts.rejectUnauthorized, true)
  assert.equal(typeof opts.checkServerIdentity, 'function')
  assert.deepEqual(tlsFor(bridgeConfig({ PROTON_BRIDGE_USER: 'a', PROTON_BRIDGE_PASS: 'p' })!), { rejectUnauthorized: false })
})

// ── Faro's vault with a Pass-linked login ──

function memorySecrets() {
  const m = new Map<string, string>()
  return { get: async (k: string) => m.get(k), set: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k), map: m }
}

test('vault: a Pass-linked login keeps only a reference and resolves at fill time, same domain rules', async () => {
  const dir = tmp('vault')
  const db = new Db(dir)
  const secrets = memorySecrets()
  const vault = new Vault(db, secrets)
  const reads: { ref: unknown; reason: string }[] = []
  vault.passReader = async (ref, _field, reason) => (reads.push({ ref, reason }), 'from-pass-123')
  const item = await vault.addPassLogin({ label: 'Banco', domain: 'https://www.banco.example/login', username: 'ana', shareId: 'shr_A', itemId: 'itm_1' })
  assert.equal(item.brand, PASS_BRAND)
  assert.deepEqual(item.domains, ['banco.example'])
  assert.ok(![...secrets.map.values()].some((v) => v.includes('from-pass')), 'no password stored in Faro')
  assert.deepEqual(vault.loginsFor('app.banco.example').map((i) => i.id), [item.id])
  assert.deepEqual(vault.loginsFor('banco.example.evil.com'), [])
  const s = await vault.secret<{ password: string }>(item.id, 'Iniciar sesión en banco.example como ana')
  assert.equal(s.password, 'from-pass-123')
  assert.deepEqual(reads[0]!.ref, { shareId: 'shr_A', itemId: 'itm_1' })
  // Automatic mode can read under a standing grant; do not claim a fresh human approval on every read.
  assert.match(reads[0]!.reason, /^Faro: Iniciar sesión en banco\.example como ana$/)
  await vault.secret(item.id)
  assert.match(reads[1]!.reason, /«Banco» en banco\.example/)
  await assert.rejects(vault.addPassLogin({ domain: 'x.com', username: 'u', shareId: '../x', itemId: 'i' }), /inválida/)
  // Ordinary logins are untouched.
  const plain = await vault.addLogin({ domain: 'x.com', username: 'u', password: 'pw' })
  assert.deepEqual(await vault.secret(plain.id), { password: 'pw' })
  // Without a Pass connection the default reader explains what to do.
  const fresh = new Vault(db, memorySecrets())
  const linked = await fresh.addPassLogin({ domain: 'y.com', username: 'u', shareId: 's', itemId: 'i' })
  await assert.rejects(fresh.secret(linked.id), /Proton Pass no está conectado/)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('proton catalog entry: one entry, run as a bundled connector', () => {
  const e = MCP_CATALOG.filter((x) => x.id === 'proton')
  assert.equal(e.length, 1)
  assert.equal(e[0]!.command, 'faro:proton')
  assert.equal(PROTON_CATALOG_ENTRY.setup, 'proton')
  assert.equal(e[0]!.fields.length, 0)
})

test('proton calendar: a daily event of years ago still reaches today (what came before the range is not counted)', async () => {
  const { expand } = await import('../mcp/proton/src/calendar.ts')
  const ics = (uid: string, start: string, rule: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//x//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20190301T000000Z\r\nDTSTART:${start}\r\nDTEND:${start.replace(/T(\d\d)/, (_m, h) => `T${String(+h + 1).padStart(2, '0')}`)}\r\nRRULE:${rule}\r\nSUMMARY:${uid}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`
  const from = new Date('2026-11-13T00:00:00Z')
  const to = new Date('2026-11-20T00:00:00Z')
  const daily = expand(ics('Pastilla', '20190301T080000Z', 'FREQ=DAILY'), 'c', from, to)
  assert.ok(daily.length >= 7 && daily.length <= 8, `daily: ${daily.length}`)
  const weekdays = expand(ics('Standup', '20180301T090000Z', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'), 'c', from, to)
  assert.ok(weekdays.length >= 5, `weekdays: ${weekdays.length}`)
})
