import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  appBundleOf,
  checkOffer,
  compareVersions,
  downloadVerified,
  fetchFromSources,
  fetchLatestManifest,
  installHelperScript,
  NOT_PUBLISHED,
  parseManifest,
  feedMismatch,
  rollbackFor,
  rollbackHelperScript,
  teamRequirement,
  isNewer,
  movedSource,
  manifestMessage,
  MANIFEST_NAME,
  publicKeyFrom,
  publicKeysFrom,
  siblings,
  SIGNATURE_NAME,
  stageUpdate,
  trustedJournal,
  UpdateError,
  updateSources,
  verifyManifest,
  type Fetch,
  type Manifest,
  type Run,
} from '../src/update-core.ts'
import { updateDownloadDir } from '../src/update-core.ts'
import { HELPER_TAG, spawnHelper } from '../src/update-spawn.ts'
import { adoptLegacyUpdates, dropStaleHelperPid, helperAlive, helperFiles, legacyUpdateDir, retireUpdate, updateFiles, updateStateDir } from '../src/update-state.ts'

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const b64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  return { privateKey, publicKey: publicKeyFrom(b64), b64 }
}

const ZIP_BYTES = Buffer.from('PK\u0003\u0004 not really a zip, but the bytes the manifest names')
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    schema: 1,
    product: 'faro-mac',
    bundleId: 'com.faro.desktop',
    version: '0.2.0',
    build: 2,
    notes: 'Arreglos.',
    url: 'https://github.com/owner/repo/releases/download/v0.2.0/Faro-0.2.0-mac.zip',
    name: 'Faro-0.2.0-mac.zip',
    sha256: sha(ZIP_BYTES),
    size: ZIP_BYTES.length,
    minimumSystemVersion: '13.0',
    arch: ['arm64'],
    publishedAt: '2026-11-03T10:00:00.000Z',
    ...over,
  }
}

function signed(m: unknown, privateKey: KeyObject) {
  const bytes = Buffer.from(JSON.stringify(m, null, 2) + '\n')
  return { bytes, sig: sign(null, manifestMessage(bytes), privateKey).toString('base64') }
}

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return (e as UpdateError).code
  }
  return 'resolved'
}
const codeSync = (f: () => unknown) => {
  try {
    f()
  } catch (e) {
    return (e as UpdateError).code
  }
  return 'returned'
}

const here = { version: '0.1.0', build: 1, bundleId: 'com.faro.desktop', systemVersion: '26.1.0', arch: 'arm64' }

// ── Versions ─────────────────────────────────────────────────────────────────────────────────────────────

describe('versions', () => {
  test('compareVersions orders by numbers, not text', () => {
    assert.ok(compareVersions('0.10.0', '0.9.9') > 0)
    assert.ok(compareVersions('1.0.0', '0.99.99') > 0)
    assert.equal(compareVersions('v1.2.3', '1.2.3'), 0)
    assert.equal(compareVersions('1.2', '1.2.0'), 0)
    assert.ok(compareVersions('1.0.0-beta.1', '1.0.0') < 0)
    assert.ok(compareVersions('1.0.0', '1.0.0-rc.1') > 0)
    assert.equal(compareVersions('nonsense', '1.0.0'), 0)
  })

  test('compareVersions orders prerelease tags as SemVer 2.0 does: numeric identifiers as numbers', () => {
    assert.ok(compareVersions('1.0.0-beta.10', '1.0.0-beta.2') > 0)
    assert.ok(compareVersions('1.0.0-beta.2', '1.0.0-beta.10') < 0)
    assert.ok(compareVersions('1.0.0-rc.1', '1.0.0-beta.11') > 0)
    assert.ok(compareVersions('1.0.0-beta', '1.0.0-beta.1') < 0, 'a shorter list is older')
    assert.ok(compareVersions('1.0.0-1', '1.0.0-alpha') < 0, 'a numeric identifier is before a text one')
    assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.2'), 0)
    assert.equal(isNewer({ version: '1.0.0-beta.10', build: 12 }, { version: '1.0.0-beta.2', build: 11 }), true)
  })

  test('rollbackFor: the way back is offered while the previous version is kept, and says whether the update had confirmed', () => {
    const journal = { from: { version: '0.2.0', build: 2 }, to: { version: '0.3.0', build: 3 }, target: '/x', backup: '/y', stageDir: '/z', at: 'now' }
    const now = { version: '0.3.0', build: 3 }
    assert.deepEqual(rollbackFor(journal, now, true), { version: '0.2.0', confirmed: false })
    assert.deepEqual(rollbackFor({ ...journal, confirmedAt: 'then' }, now, true), { version: '0.2.0', confirmed: true })
    assert.equal(rollbackFor(journal, now, false), null)
    assert.equal(rollbackFor(journal, { version: '0.2.0', build: 2 }, true), null)
    assert.equal(rollbackFor(null, now, true), null)
  })

  test('feedMismatch: what was published must be what the repos a copy carries lead to', () => {
    const m = (version: string, movedTo?: string) => ({ version, build: 1, movedTo }) as any
    const carried = ['o/old', 'o/new']
    // Published to o/new while o/old, read first, still has releases: copies never see it.
    assert.match(feedMismatch({ repo: 'o/new', found: { repo: 'o/old', manifest: m('0.3.0') }, carried })!, /leen o\/old/)
    assert.equal(feedMismatch({ repo: 'o/old', found: { repo: 'o/old', manifest: m('0.4.0') }, version: '0.4.0', carried }), null)
    // A signed move is how a release is meant to be found elsewhere.
    assert.equal(feedMismatch({ repo: 'o/new', found: { repo: 'o/old', manifest: m('0.4.0', 'o/new') }, carried }), null)
    assert.match(feedMismatch({ found: { repo: 'o/old', manifest: m('0.3.0') }, version: '0.4.0', carried })!, /ven la 0\.3\.0/)
  })

  test('isNewer: a higher version, or the same version with a higher build', () => {
    assert.equal(isNewer({ version: '0.2.0', build: 1 }, { version: '0.1.0', build: 9 }), true)
    assert.equal(isNewer({ version: '0.1.0', build: 2 }, { version: '0.1.0', build: 1 }), true)
    assert.equal(isNewer({ version: '0.1.0', build: 1 }, { version: '0.1.0', build: 1 }), false)
    assert.equal(isNewer({ version: '0.0.9', build: 99 }, { version: '0.1.0', build: 1 }), false)
    assert.equal(isNewer({ version: 'x', build: 9 }, { version: '0.1.0', build: 1 }), false)
  })
})

// ── The signed manifest ──────────────────────────────────────────────────────────────────────────────────

describe('manifest signature', () => {
  const k = keyPair()

  test('a good signature verifies and the manifest is read', () => {
    const { bytes, sig } = signed(manifest(), k.privateKey)
    const m = verifyManifest(bytes, sig, [k.publicKey])
    assert.equal(m.version, '0.2.0')
    assert.equal(m.sha256, sha(ZIP_BYTES))
  })

  test('one changed byte in the manifest fails', () => {
    const { bytes, sig } = signed(manifest(), k.privateKey)
    const tampered = Buffer.from(bytes.toString().replace('"size": ', '"size":  '))
    assert.equal(codeSync(() => verifyManifest(tampered, sig, [k.publicKey])), 'signature')
    const evil = Buffer.from(bytes.toString().replace(sha(ZIP_BYTES), sha(Buffer.from('malware'))))
    assert.equal(codeSync(() => verifyManifest(evil, sig, [k.publicKey])), 'signature')
  })

  test('a signature from another key fails', () => {
    const other = keyPair()
    const { bytes, sig } = signed(manifest(), other.privateKey)
    assert.equal(codeSync(() => verifyManifest(bytes, sig, [k.publicKey])), 'signature')
    // with a rotation list, either key works
    assert.equal(verifyManifest(bytes, sig, [k.publicKey, other.publicKey]).version, '0.2.0')
  })

  test('a rotation: a .sig with one line per key is accepted by a copy that knows either key, and by none that knows neither (audit 2 A116)', () => {
    const oldKey = keyPair(), newKey = keyPair(), stranger = keyPair()
    const bytes = signed(manifest(), oldKey.privateKey).bytes
    const lines = [oldKey, newKey].map((p) => sign(null, manifestMessage(bytes), p.privateKey).toString('base64'))
    const both = lines.join('\n') + '\n'
    // The copy that skipped the transition release knows only the old key; a new one knows both, or only the new one.
    for (const keys of [[oldKey.publicKey], [newKey.publicKey], [oldKey.publicKey, newKey.publicKey]]) assert.equal(verifyManifest(bytes, both, keys).version, '0.2.0')
    assert.equal(codeSync(() => verifyManifest(bytes, both, [stranger.publicKey])), 'signature')
    // A garbage line, too many lines, or a line signing other bytes does not make a bad release good.
    assert.equal(codeSync(() => verifyManifest(bytes, `${lines[0]}\nnot base64\n`, [oldKey.publicKey])), 'signature')
    assert.equal(codeSync(() => verifyManifest(bytes, Array(5).fill(lines[0]).join('\n'), [oldKey.publicKey])), 'signature')
    const other = signed(manifest({ version: '9.9.9' }), oldKey.privateKey).bytes
    assert.equal(codeSync(() => verifyManifest(other, lines[1]!, [oldKey.publicKey])), 'signature')
    // As bytes (the downloaded asset) the same.
    assert.equal(verifyManifest(bytes, Buffer.from(both), [newKey.publicKey]).version, '0.2.0')
  })

  test('the signature covers the context line: a bare signature over the bytes fails', () => {
    const bytes = Buffer.from(JSON.stringify(manifest()))
    const bare = sign(null, bytes, k.privateKey).toString('base64')
    assert.equal(codeSync(() => verifyManifest(bytes, bare, [k.publicKey])), 'signature')
  })

  test('malformed signatures, no keys, non-JSON and bad fields are refused', () => {
    const { bytes, sig } = signed(manifest(), k.privateKey)
    assert.equal(codeSync(() => verifyManifest(bytes, 'not base64!', [k.publicKey])), 'signature')
    assert.equal(codeSync(() => verifyManifest(bytes, sig.slice(0, 40), [k.publicKey])), 'signature')
    assert.equal(codeSync(() => verifyManifest(bytes, sig, [])), 'noKey')
    const notJson = Buffer.from('{"schema":1,')
    assert.equal(codeSync(() => verifyManifest(notJson, sign(null, manifestMessage(notJson), k.privateKey).toString('base64'), [k.publicKey])), 'manifest')
    for (const bad of [{ url: 'http://example.com/x.zip' }, { sha256: 'abc' }, { size: -1 }, { product: 'otra-app' }, { version: 'latest' }, { arch: [] }, { size: 3 * 1024 ** 3 }]) {
      const s = signed(manifest(bad as Partial<Manifest>), k.privateKey)
      assert.equal(codeSync(() => verifyManifest(s.bytes, s.sig, [k.publicKey])), 'manifest', JSON.stringify(bad))
    }
  })

  test('publicKeysFrom drops what is not an Ed25519 key', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    assert.equal(publicKeysFrom(['', 'garbage', rsa, k.b64]).length, 1)
    assert.equal(publicKeysFrom(k.b64).length, 1)
    assert.equal(publicKeysFrom(undefined).length, 0)
  })
})

describe('checkOffer', () => {
  test('refuses a downgrade or the same version', () => {
    assert.equal(codeSync(() => checkOffer(manifest({ version: '0.0.9', build: 50 }), here)), 'downgrade')
    assert.equal(codeSync(() => checkOffer(manifest({ version: '0.1.0', build: 1 }), here)), 'downgrade')
    assert.equal(codeSync(() => checkOffer(manifest({ version: '0.1.0', build: 2 }), here)), 'returned')
    assert.equal(codeSync(() => checkOffer(manifest(), here)), 'returned')
  })

  test('refuses another app, a newer macOS or another processor', () => {
    assert.equal(codeSync(() => checkOffer(manifest({ bundleId: 'com.evil.app' }), here)), 'manifest')
    assert.equal(codeSync(() => checkOffer(manifest({ minimumSystemVersion: '27.0' }), here)), 'system')
    assert.equal(codeSync(() => checkOffer(manifest({ arch: ['x86_64'] }), here)), 'system')
    assert.equal(codeSync(() => checkOffer(manifest({ arch: ['x86_64'] }), { ...here, arch: 'x64' })), 'returned')
    // `lipo -archs` names (universal binaries list sub-architectures such as arm64e.x1)
    assert.equal(codeSync(() => checkOffer(manifest({ arch: ['x86_64', 'arm64e', 'arm64e.x1', 'arm64'] }), here)), 'returned')
  })

  test('a release signed by another team is refused before any download: a copy built from source can never install it (audit 3 B082)', () => {
    const mine = { ...here, team: 'ABCDE12345' }
    assert.equal(codeSync(() => checkOffer(manifest({ team: 'ZZZZZ99999' }), mine)), 'signer')
    assert.equal(codeSync(() => checkOffer(manifest({ team: 'ABCDE12345' }), mine)), 'returned')
    // Nothing to compare (an older manifest, or an ad hoc copy that says so by itself): as before.
    assert.equal(codeSync(() => checkOffer(manifest(), mine)), 'returned')
    assert.equal(codeSync(() => checkOffer(manifest({ team: 'ZZZZZ99999' }), here)), 'returned')
    // An old release is «nothing new», not a signer problem.
    assert.equal(codeSync(() => checkOffer(manifest({ version: '0.0.9', team: 'ZZZZZ99999' }), mine)), 'downgrade')
  })

  test('the team in a signed manifest is read strictly', () => {
    const { team: _none, ...plain } = manifest()
    assert.equal(parseManifest({ ...plain, team: 'ABCDE12345' }).team, 'ABCDE12345')
    assert.equal(parseManifest(plain).team, undefined)
    for (const team of ['abcde12345', 'SHORT', 'ABCDE123456', 7, null]) assert.equal(codeSync(() => parseManifest({ ...plain, team })), 'manifest', String(team))
  })
})

// ── Download ─────────────────────────────────────────────────────────────────────────────────────────────

const respond = (body: Buffer | string, status = 200, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : new Uint8Array(body), { status, headers })

describe('download', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-upd-dl-'))
  const fetchOf = (body: Buffer): Fetch => async () => respond(body)

  test('a matching download passes, with progress', async () => {
    const dest = join(dir, 'ok.zip')
    const seen: number[] = []
    await downloadVerified({ url: 'https://example.test/z.zip', dest, size: ZIP_BYTES.length, sha256: sha(ZIP_BYTES), fetch: fetchOf(ZIP_BYTES), userAgent: 't', onProgress: (r) => seen.push(r) })
    assert.deepEqual(readFileSync(dest), ZIP_BYTES)
    assert.equal(seen.at(-1), ZIP_BYTES.length)
  })

  test('sha256 mismatch: refused and the file is gone', async () => {
    const dest = join(dir, 'bad.zip')
    const other = Buffer.from(ZIP_BYTES.toString().replace('not', 'NOT'))
    assert.equal(await code(downloadVerified({ url: 'https://example.test/z.zip', dest, size: other.length, sha256: sha(ZIP_BYTES), fetch: fetchOf(other), userAgent: 't' })), 'corrupt')
    assert.equal(existsSync(dest), false)
  })

  test('bigger or smaller than the signed size: refused', async () => {
    const dest = join(dir, 'size.zip')
    assert.equal(await code(downloadVerified({ url: 'https://example.test/z.zip', dest, size: ZIP_BYTES.length - 5, sha256: sha(ZIP_BYTES), fetch: fetchOf(ZIP_BYTES), userAgent: 't' })), 'corrupt')
    assert.equal(await code(downloadVerified({ url: 'https://example.test/z.zip', dest, size: ZIP_BYTES.length + 5, sha256: sha(ZIP_BYTES), fetch: fetchOf(ZIP_BYTES), userAgent: 't' })), 'corrupt')
    assert.equal(existsSync(dest), false)
  })

  test('a link put where the zip goes while the download is on its way is replaced, never written through', async () => {
    // Boxed code may write in the temporary folder: it could plant `faro-update/Faro-x-mac.zip → faro.db` (or her
    // login keychain) and have the main process, outside every box, write the zip over it.
    const victim = join(dir, 'faro.db')
    writeFileSync(victim, 'her database')
    const dest = join(dir, 'planted.zip')
    const planting: Fetch = async () => {
      symlinkSync(victim, dest)
      return respond(ZIP_BYTES)
    }
    await downloadVerified({ url: 'https://example.test/z.zip', dest, size: ZIP_BYTES.length, sha256: sha(ZIP_BYTES), fetch: planting, userAgent: 't' })
    assert.equal(readFileSync(victim, 'utf8'), 'her database')
    assert.equal(lstatSync(dest).isSymbolicLink(), false)
    assert.deepEqual(readFileSync(dest), ZIP_BYTES)
  })

  test('offline, 404 and plain http are reported', async () => {
    const dest = join(dir, 'x.zip')
    const base = { dest, size: 1, sha256: sha(ZIP_BYTES), userAgent: 't' }
    assert.equal(await code(downloadVerified({ ...base, url: 'https://example.test/z.zip', fetch: async () => Promise.reject(new TypeError('fetch failed')) })), 'offline')
    assert.equal(await code(downloadVerified({ ...base, url: 'https://example.test/z.zip', fetch: async () => respond('Not Found', 404) })), 'private')
    assert.equal(await code(downloadVerified({ ...base, url: 'http://example.test/z.zip', fetch: fetchOf(ZIP_BYTES) })), 'manifest')
  })

  test('a write that fails midway (disk full) ends as «disk» and removes the partial file, never hangs (audit 3 B017)', { timeout: 30_000 }, async () => {
    // `ulimit -f` makes the write fail with EFBIG exactly as a full disk would (a failed write destroys the stream and
    // 'drain' never comes): before, the download loop waited for 'drain' for ever and the updater stayed «downloading».
    const script = join(dir, 'efbig.mjs')
    const dest = join(dir, 'efbig.zip')
    writeFileSync(
      script,
      `import { downloadVerified } from ${JSON.stringify(new URL('../src/update-core.ts', import.meta.url).href)}
const body = Buffer.alloc(6 * 1024 * 1024, 1)
const fetch = async () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < body.length; i += 65536) c.enqueue(body.subarray(i, i + 65536)); c.close() } }))
try { await downloadVerified({ url: 'https://x.test/z.zip', dest: process.argv[2], size: body.length, sha256: 'x', fetch, userAgent: 't' }); console.log('resolved') } catch (e) { console.log('code=' + e.code) }
`,
    )
    const r = spawnSync('/bin/sh', ['-c', 'ulimit -f 2048; exec "$0" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$@"', process.execPath, script, dest], { encoding: 'utf8', timeout: 20_000 })
    assert.equal(r.signal, null, `the download hung and was killed: ${r.stderr}`)
    assert.match(r.stdout, /^code=disk$/m, r.stdout + r.stderr)
    assert.doesNotMatch(r.stderr, /Unhandled|unhandled/, r.stderr)
    assert.equal(existsSync(dest), false)
  })

  test('a connection that goes silent mid-download is given up as offline, and the partial file goes (audit 3 B050)', { timeout: 10_000 }, async () => {
    const dest = join(dir, 'silent.zip')
    // One chunk, then nothing and no end: the stream does not even react to the abort (the download must not depend on that).
    const stalls: Fetch = async () => new Response(new ReadableStream({ start: (c) => c.enqueue(ZIP_BYTES.subarray(0, 10)) }))
    assert.equal(await code(downloadVerified({ url: 'https://example.test/z.zip', dest, size: ZIP_BYTES.length, sha256: sha(ZIP_BYTES), fetch: stalls, userAgent: 't', idleMs: 80 })), 'offline')
    assert.equal(existsSync(dest), false)
  })

  test('a request that never answers is given up as offline; a slow but steady download is not', { timeout: 10_000 }, async () => {
    const dest = join(dir, 'slow.zip')
    const never: Fetch = () => new Promise<Response>(() => undefined)
    assert.equal(await code(downloadVerified({ url: 'https://example.test/z.zip', dest, size: ZIP_BYTES.length, sha256: sha(ZIP_BYTES), fetch: never, userAgent: 't', idleMs: 80 })), 'offline')
    // Chunks every 30 ms for longer than idleMs in all: only a pause longer than idleMs counts.
    const steady: Fetch = async () => {
      let i = 0
      return new Response(
        new ReadableStream({
          async pull(c) {
            if (i >= ZIP_BYTES.length) return c.close()
            await new Promise((r) => setTimeout(r, 30))
            c.enqueue(ZIP_BYTES.subarray(i, i + 8))
            i += 8
          },
        }),
      )
    }
    await downloadVerified({ url: 'https://example.test/z.zip', dest, size: ZIP_BYTES.length, sha256: sha(ZIP_BYTES), fetch: steady, userAgent: 't', idleMs: 120 })
    assert.deepEqual(readFileSync(dest), ZIP_BYTES)
  })
})

// ── GitHub Releases ──────────────────────────────────────────────────────────────────────────────────────

describe('GitHub feed', () => {
  const k = keyPair()
  const repo = 'luumlabs/faro'
  const api = `https://api.github.com/repos/${repo}`
  const dl = `https://github.com/${repo}/releases/download/v0.2.0`
  const latestDl = `https://github.com/${repo}/releases/latest/download`

  function fakeFetch(routes: Record<string, () => Response>, seen: { url: string; headers: Record<string, string> }[] = []): Fetch {
    return async (url, init) => {
      seen.push({ url, headers: init?.headers ?? {} })
      const r = routes[url]
      return r ? r() : respond('Not Found', 404)
    }
  }
  const release = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      tag_name: 'v0.2.0',
      html_url: `https://github.com/${repo}/releases/tag/v0.2.0`,
      draft: false,
      prerelease: false,
      assets: [
        { name: MANIFEST_NAME, browser_download_url: `${dl}/${MANIFEST_NAME}` },
        { name: SIGNATURE_NAME, browser_download_url: `${dl}/${SIGNATURE_NAME}` },
        { name: 'Faro-0.2.0-mac.zip', browser_download_url: `${dl}/Faro-0.2.0-mac.zip` },
      ],
      ...over,
    })

  test('finds and verifies the manifest of the latest release, with a User-Agent', async () => {
    const { bytes, sig } = signed(manifest(), k.privateKey)
    const seen: { url: string; headers: Record<string, string> }[] = []
    const r = await fetchLatestManifest({
      repo,
      keys: [k.publicKey],
      userAgent: 'Faro/0.1.0 (macOS 26.1; arm64)',
      fetch: fakeFetch({ [`${api}/releases/latest`]: () => respond(release()), [`${dl}/${MANIFEST_NAME}`]: () => respond(bytes), [`${dl}/${SIGNATURE_NAME}`]: () => respond(sig) }, seen),
    })
    assert.equal(r.manifest?.version, '0.2.0')
    assert.equal(r.tag, 'v0.2.0')
    assert.ok(seen.every((s) => s.headers['User-Agent']?.startsWith('Faro/')))
  })

  test('404 on the release and on the repo: «aún no están activadas» (plain words, U8)', async () => {
    const e = await fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: fakeFetch({}) }).catch((x) => x)
    assert.equal(e.code, 'private')
    assert.equal(e.message, NOT_PUBLISHED)
    assert.doesNotMatch(e.message, /privado|repositorio/)
    const e401 = await fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: fakeFetch({ [`${api}/releases/latest`]: () => respond('', 401), [api]: () => respond('', 401) }) }).catch((x) => x)
    assert.equal(e401.code, 'private')
  })

  test('a public repo with no release yet is simply nothing new', async () => {
    const r = await fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: fakeFetch({ [api]: () => respond('{}') }) })
    assert.equal(r.manifest, null)
  })

  test('a release without the Mac manifest, a draft or a prerelease: nothing new', async () => {
    for (const over of [{ assets: [] }, { draft: true }, { prerelease: true }]) {
      const r = await fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: fakeFetch({ [`${api}/releases/latest`]: () => respond(release(over)) }) })
      assert.equal(r.manifest, null, JSON.stringify(over))
    }
  })

  test('a tampered manifest on the release is refused', async () => {
    const { bytes, sig } = signed(manifest(), k.privateKey)
    const evil = Buffer.from(bytes.toString().replace('Arreglos.', 'Instala esto.'))
    const e = await fetchLatestManifest({
      repo,
      keys: [k.publicKey],
      userAgent: 't',
      fetch: fakeFetch({ [`${api}/releases/latest`]: () => respond(release()), [`${dl}/${MANIFEST_NAME}`]: () => respond(evil), [`${dl}/${SIGNATURE_NAME}`]: () => respond(sig) }),
    }).catch((x) => x)
    assert.equal(e.code, 'signature')
  })

  test('rate limited: the same files through releases/latest/download, else a retry time', async () => {
    const { bytes, sig } = signed(manifest(), k.privateKey)
    const limited = () => respond('rate limited', 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) })
    const r = await fetchLatestManifest({
      repo,
      keys: [k.publicKey],
      userAgent: 't',
      fetch: fakeFetch({ [`${api}/releases/latest`]: limited, [`${latestDl}/${MANIFEST_NAME}`]: () => respond(bytes), [`${latestDl}/${SIGNATURE_NAME}`]: () => respond(sig) }),
    })
    assert.equal(r.manifest?.version, '0.2.0')
    const e = await fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: fakeFetch({ [`${api}/releases/latest`]: limited }) }).catch((x) => x)
    assert.equal(e.code, 'rateLimited')
    assert.ok(e.retryAt > Date.now())
  })

  test('a GitHub that accepts the connection and goes silent is given up as offline, at the answer or in its body (audit 3 B050)', { timeout: 10_000 }, async () => {
    // Neither fetch reacts to the abort: the check must end by its own deadline, so the schedule can go on.
    const silent: Fetch = () => new Promise<Response>(() => undefined)
    assert.equal(await code(fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: silent, timeoutMs: 80 })), 'offline')
    const halfBody: Fetch = async () => new Response(new ReadableStream({ start: (c) => c.enqueue(Buffer.from('{"tag_name"')) }))
    assert.equal(await code(fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: halfBody, timeoutMs: 80 })), 'offline')
    // A normal answer still comes through under the same deadline.
    const { bytes, sig } = signed(manifest(), k.privateKey)
    const r = await fetchLatestManifest({
      repo,
      keys: [k.publicKey],
      userAgent: 't',
      timeoutMs: 2_000,
      fetch: fakeFetch({ [`${api}/releases/latest`]: () => respond(release()), [`${dl}/${MANIFEST_NAME}`]: () => respond(bytes), [`${dl}/${SIGNATURE_NAME}`]: () => respond(sig) }),
    })
    assert.equal(r.manifest?.version, '0.2.0')
  })

  test('offline and no key are reported; a bad repo name is never asked for', async () => {
    assert.equal(await code(fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 't', fetch: async () => Promise.reject(new TypeError('getaddrinfo ENOTFOUND')) })), 'offline')
    assert.equal(await code(fetchLatestManifest({ repo, keys: [], userAgent: 't', fetch: fakeFetch({}) })), 'noKey')
    let asked = false
    assert.equal(await code(fetchLatestManifest({ repo: '../../evil', keys: [k.publicKey], userAgent: 't', fetch: async () => ((asked = true), respond('')) })), 'private')
    assert.equal(asked, false)
  })

  test('end to end over real HTTP: API → manifest → zip download', async () => {
    const { bytes, sig } = signed(manifest(), k.privateKey)
    let base = ''
    const server = createServer((req, res) => {
      if (!req.headers['user-agent']?.startsWith('Faro/')) return res.writeHead(403).end()
      if (req.url === `/api/repos/${repo}/releases/latest`)
        return res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ tag_name: 'v0.2.0', assets: [{ name: MANIFEST_NAME, browser_download_url: `${base}/dl/m` }, { name: SIGNATURE_NAME, browser_download_url: `${base}/dl/s` }] }),
        )
      // GitHub answers asset downloads with a redirect to its storage
      if (req.url === '/dl/m') return res.writeHead(302, { location: `${base}/storage/m` }).end()
      if (req.url === '/storage/m') return res.writeHead(200).end(bytes)
      if (req.url === '/dl/s') return res.writeHead(200).end(sig)
      if (req.url === '/dl/zip') return res.writeHead(200, { 'content-length': String(ZIP_BYTES.length) }).end(ZIP_BYTES)
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    try {
      const r = await fetchLatestManifest({ repo, keys: [k.publicKey], userAgent: 'Faro/0.1.0', fetch, apiBase: `${base}/api`, webBase: base })
      assert.equal(r.manifest?.version, '0.2.0')
      const dest = join(mkdtempSync(join(tmpdir(), 'faro-upd-http-')), 'z.zip')
      await downloadVerified({ url: `${base}/dl/zip`, dest, size: r.manifest!.size, sha256: r.manifest!.sha256, fetch, userAgent: 'Faro/0.1.0' })
      assert.deepEqual(readFileSync(dest), ZIP_BYTES)
    } finally {
      server.close()
    }
  })
})

// ── Staging (codesign, ditto and plutil mocked) ──────────────────────────────────────────────────────────

describe('stageUpdate', () => {
  const TEAM = 'ABCDE12345'
  const DR = `identifier "com.faro.desktop" and anchor apple generic and certificate leaf[subject.CN] = "Apple Development: x (ABCD)" and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */`

  interface Fake {
    current?: { team?: string; adhoc?: boolean; req?: string; runtime?: boolean }
    next?: { team?: string; adhoc?: boolean; id?: string; runtime?: boolean }
    plist?: Record<string, unknown>
    apps?: string[]
    verifyFails?: boolean
    requirementFails?: boolean
  }

  function fakeRun(f: Fake, calls: string[][] = []): Run {
    return async (cmd, args) => {
      calls.push([cmd, ...args])
      const app = args.at(-1) ?? ''
      const isCurrent = app.endsWith('/current/Faro.app')
      if (cmd.endsWith('ditto')) {
        const dest = args.at(-1)!
        for (const a of f.apps ?? ['Faro.app']) mkdirSync(join(dest, a, 'Contents'), { recursive: true })
        return { stdout: '', stderr: '' }
      }
      if (cmd.endsWith('plutil')) return { stdout: JSON.stringify({ CFBundleIdentifier: 'com.faro.desktop', CFBundleShortVersionString: '0.2.0', CFBundleVersion: '2', LSMinimumSystemVersion: '13.0', ...f.plist }), stderr: '' }
      if (cmd.endsWith('codesign') && args[0] === '-dv') {
        const who = isCurrent ? { id: 'com.faro.desktop', ...f.current } : { id: 'com.faro.desktop', team: TEAM, ...f.next }
        const team = isCurrent ? (f.current?.team ?? TEAM) : who.team
        const adhoc = isCurrent ? f.current?.adhoc : f.next?.adhoc
        const runtime = isCurrent ? f.current?.runtime : f.next?.runtime
        const cd = `CodeDirectory v=20500 size=308 flags=${runtime ? '0x10000(runtime)' : '0x0(none)'} hashes=3+7 location=embedded`
        return { stdout: '', stderr: `Executable=${app}/Contents/MacOS/Faro\nIdentifier=${who.id}\nFormat=app bundle\n${cd}\n${adhoc ? 'Signature=adhoc\nTeamIdentifier=not set' : `TeamIdentifier=${team}`}\n` }
      }
      if (cmd.endsWith('codesign') && args[0] === '-d') {
        const adhoc = isCurrent ? f.current?.adhoc : f.next?.adhoc
        return { stdout: `designated => ${adhoc ? 'cdhash H"0123"' : isCurrent ? (f.current?.req ?? DR) : DR}\n`, stderr: '' }
      }
      if (cmd.endsWith('codesign') && args[0] === '--verify') {
        const withReq = args.some((a) => a.startsWith('-R='))
        if (withReq && f.requirementFails) throw new Error('codesign: test-requirement: code failed to satisfy specified code requirement(s)')
        if (!withReq && f.verifyFails) throw new Error('codesign: a sealed resource is missing or invalid')
        return { stdout: '', stderr: '' }
      }
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    }
  }

  const root = mkdtempSync(join(tmpdir(), 'faro-upd-stage-'))
  const opts = (f: Fake, calls?: string[][]) => ({
    zip: join(root, 'x.zip'),
    stageDir: join(root, '.Faro-update'),
    manifest: manifest(),
    current: { app: join(root, 'current', 'Faro.app'), bundleId: 'com.faro.desktop', version: '0.1.0', build: 1 },
    systemVersion: '26.1.0',
    run: fakeRun(f, calls),
  })

  test('the same signer, a valid signature and the signed version: staged', async () => {
    const calls: string[][] = []
    const app = await stageUpdate(opts({}, calls))
    assert.equal(app, join(root, '.Faro-update', 'Faro.app'))
    // the new app was held to «an Apple certificate of the same team, for this app», not to the running app's own
    // requirement (which pins the certificate's name: a renewed one or Developer ID must still be accepted, U5)
    assert.ok(calls.some((c) => c[0]!.endsWith('codesign') && c.includes('--strict') && c.some((a) => a === `-R=identifier "com.faro.desktop" and anchor apple generic and certificate leaf[subject.OU] = "${TEAM}"`)))
    assert.ok(!calls.some((c) => c.some((a) => a === `-R=${DR}`)))
  })

  test('another team: refused (signer), and nothing is left staged', async () => {
    assert.equal(await code(stageUpdate(opts({ next: { team: 'EVILTEAM00' } }))), 'signer')
    assert.equal(existsSync(join(root, '.Faro-update')), false)
  })

  test('the running app\u2019s designated requirement not met: refused', async () => {
    assert.equal(await code(stageUpdate(opts({ requirementFails: true }))), 'signer')
  })

  test('the hardened runtime: kept by an update, gained by one, never lost by one', async () => {
    assert.ok(await stageUpdate(opts({ current: { runtime: true }, next: { runtime: true } })))
    assert.ok(await stageUpdate(opts({ current: { runtime: false }, next: { runtime: true } })))
    assert.equal(await code(stageUpdate(opts({ current: { runtime: true }, next: { runtime: false } }))), 'signer')
  })

  test('a new app signed ad hoc: refused', async () => {
    assert.equal(await code(stageUpdate(opts({ next: { adhoc: true } }))), 'signer')
  })

  test('another bundle identifier in the signature: refused', async () => {
    assert.equal(await code(stageUpdate(opts({ next: { id: 'com.evil.app' } }))), 'signer')
  })

  test('the running app signed ad hoc: nothing to compare with', async () => {
    assert.equal(await code(stageUpdate(opts({ current: { adhoc: true } }))), 'unsigned')
  })

  test('a broken code signature: refused', async () => {
    assert.equal(await code(stageUpdate(opts({ verifyFails: true }))), 'verify')
  })

  test('the app is not the signed version, or is older: refused', async () => {
    assert.equal(await code(stageUpdate(opts({ plist: { CFBundleShortVersionString: '0.3.0' } }))), 'verify')
    assert.equal(await code(stageUpdate(opts({ plist: { CFBundleIdentifier: 'com.evil.app' } }))), 'verify')
    const old = { ...opts({ plist: { CFBundleShortVersionString: '0.0.9', CFBundleVersion: '9' } }), manifest: manifest({ version: '0.0.9', build: 9 }) }
    assert.equal(await code(stageUpdate(old)), 'downgrade')
  })

  test('a zip with something besides one app: refused', async () => {
    assert.equal(await code(stageUpdate(opts({ apps: ['Faro.app', 'Other.app'] }))), 'verify')
    assert.equal(await code(stageUpdate(opts({ apps: ['payload'] }))), 'verify')
  })

  test('needs a newer macOS than this Mac: refused', async () => {
    assert.equal(await code(stageUpdate({ ...opts({ plist: { LSMinimumSystemVersion: '27.0' } }) })), 'system')
  })
})

// ── Paths ────────────────────────────────────────────────────────────────────────────────────────────────

test('the release zip is downloaded where no box can write, the terminal’s in «Automático» included (audit 2 A143)', async (t) => {
  // In the shared temporary folder a boxed process could swap the zip between its hash and the unzip.
  const { SANDBOX_EXEC, sandboxProfile } = await import('../../server/src/tools/seatbelt.ts')
  if (!existsSync(SANDBOX_EXEC)) return t.skip('no sandbox-exec on this Mac')
  const home = mkdtempSync(join(tmpdir(), 'faro-update-box-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, 'Library', 'Application Support', 'Faro')
  const work = join(data, 'Trabajo', 'agt_1')
  mkdirSync(work, { recursive: true })
  const profile = sandboxProfile({ workDir: work, dataDir: data, home, network: 'none', scope: 'home', ports: [47820] })
  const write = (file: string) => spawnSync(SANDBOX_EXEC, ['-p', profile, '/bin/sh', '-c', 'printf x >> "$1"', 'sh', file], { encoding: 'utf8' })
  const dir = updateDownloadDir(data)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  assert.notEqual(write(join(dir, 'Faro-1.0.0-mac.zip')).status, 0)
  assert.equal(existsSync(join(dir, 'Faro-1.0.0-mac.zip')), false)
  // The place it used to have, under the temporary folder, was open to that box.
  const old = join(tmpdir(), `faro-update-old-${process.pid}`)
  mkdirSync(old, { recursive: true })
  t.after(() => rmSync(old, { recursive: true, force: true }))
  assert.equal(write(join(old, 'Faro-1.0.0-mac.zip')).status, 0)
})

test('the update state is kept where no box can write: no request to go back, no «it started», no failure note (audit 2 A082)', async (t) => {
  // The helper runs outside every box: a request file makes it go back, a marker makes it stop watching (no rollback
  // then), and a failure note for the next version keeps it from being announced.
  const { SANDBOX_EXEC, sandboxProfile } = await import('../../server/src/tools/seatbelt.ts')
  if (!existsSync(SANDBOX_EXEC)) return t.skip('no sandbox-exec on this Mac')
  const home = mkdtempSync(join(tmpdir(), 'faro-update-state-box-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, 'Library', 'Application Support', 'Faro')
  const work = join(data, 'Trabajo', 'agt_1')
  mkdirSync(work, { recursive: true })
  const profile = sandboxProfile({ workDir: work, dataDir: data, home, network: 'none', scope: 'home', ports: [47820] })
  const box = (script: string, file: string) => spawnSync(SANDBOX_EXEC, ['-p', profile, '/bin/sh', '-c', script, 'sh', file], { encoding: 'utf8' }).status
  const next = { version: '9.9.9', build: 99 }
  const f = updateFiles(updateStateDir(data))
  // Not even the folder, while it is not there yet.
  assert.notEqual(box('mkdir -p "$1"', f.dir), 0)
  assert.equal(existsSync(f.dir), false)
  mkdirSync(f.dir, { recursive: true })
  for (const file of [f.request, f.marker(next), f.failed, f.journal, f.source, f.pid]) {
    assert.notEqual(box('printf x > "$1"', file), 0, file)
    assert.equal(existsSync(file), false, file)
  }
  // What this version's own helpers are given.
  const journal = { from: { version: '1.0.0', build: 1 }, to: next, target: '/A/Faro.app', backup: '/A/.Faro-previous.app', stageDir: '/A/.Faro-update', at: 'now' }
  assert.equal(helperFiles(data, journal).dir, f.dir)
  assert.equal(helperFiles(data, null).dir, f.dir)
  // Where versions before kept it, the data folder's updates/, was open to that box.
  const old = updateFiles(legacyUpdateDir(data))
  mkdirSync(old.dir)
  for (const file of [old.request, old.marker(next), old.failed]) assert.equal(box('printf x > "$1"', file), 0, file)
})

describe('the update state of a version that kept it in updates/', () => {
  const k = keyPair()
  const N = { version: '0.2.0', build: 2 }
  function setup(name: string) {
    const root = mkdtempSync(join(tmpdir(), `faro legacy ${name}-`))
    const target = join(root, 'Faro.app')
    const data = join(root, 'data')
    const old = updateFiles(legacyUpdateDir(data))
    const now = updateFiles(updateStateDir(data))
    mkdirSync(old.dir, { recursive: true })
    const own = siblings(target)
    const journal = { from: { version: '0.1.0', build: 1 }, to: N, target, backup: own.backup, stageDir: own.stageDir, at: '2026-11-13T10:00:00.000Z' }
    const announcing = signed(manifest({ movedTo: 'luumlabs/new-home' } as Partial<Manifest>), k.privateKey)
    const source = { repo: 'luumlabs/new-home', from: 'luumlabs/faro', at: 'now', manifest: announcing.bytes.toString('utf8'), signature: announcing.sig }
    const read = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null)
    return { root, target, data, old, now, journal, source, read, adopt: (alive: boolean) => adoptLegacyUpdates({ dataDir: data, target, here: N, keys: [k.publicKey], alive: () => alive }) }
  }

  test('the update that brought this version is taken, marked as the version before’s, and its folder stays while its helper waits', () => {
    const p = setup('taken')
    writeFileSync(p.old.journal, JSON.stringify(p.journal))
    writeFileSync(p.old.source, JSON.stringify(p.source))
    writeFileSync(p.old.pid, '4242\n')
    p.adopt(true)
    assert.deepEqual(p.read(p.now.journal), { ...p.journal, legacy: true })
    assert.deepEqual(trustedJournal(p.read(p.now.journal), p.target), { ...p.journal, legacy: true })
    assert.equal(movedSource(p.read(p.now.source), [k.publicKey]), 'luumlabs/new-home')
    // Its helper, started by the version before, looks there: the marker and a request to go back go where it waits.
    const helper = helperFiles(p.data, trustedJournal(p.read(p.now.journal), p.target))
    assert.equal(helper.marker(N), p.old.marker(N))
    assert.equal(helper.request, p.old.request)
    assert.ok(existsSync(p.old.journal), 'the version before reads it if its helper goes back to it')
    // Taken again at a second start (a «Reintentar»): what this version made of it since stays.
    writeFileSync(p.now.journal, JSON.stringify({ ...p.journal, legacy: true, confirmedAt: '2026-11-13T10:05:00.000Z' }))
    p.adopt(true)
    assert.equal(p.read(p.now.journal).confirmedAt, '2026-11-13T10:05:00.000Z')
    // Its helper ended: the folder goes, what was taken stays.
    p.adopt(false)
    assert.equal(existsSync(p.old.dir), false)
    assert.equal(p.read(p.now.journal).legacy, true)
    assert.equal(movedSource(p.read(p.now.source), [k.publicKey]), 'luumlabs/new-home')
    rmSync(p.root, { recursive: true, force: true })
  })

  test('nothing else there is believed, and a link where the folder or its files were leads nowhere', () => {
    const p = setup('forged')
    const victim = join(p.root, 'victim')
    mkdirSync(victim)
    writeFileSync(join(victim, 'keep.txt'), 'hers')
    for (const forged of [
      { ...p.journal, stageDir: join(p.root, 'elsewhere') },
      { ...p.journal, confirmedAt: '2026-11-13T10:05:00.000Z' },
      { ...p.journal, to: { version: '0.3.0', build: 3 } },
    ]) {
      writeFileSync(p.old.journal, JSON.stringify(forged))
      writeFileSync(p.old.source, JSON.stringify({ repo: 'someone/empty' }))
      writeFileSync(p.old.failed, JSON.stringify({ version: '0.3.0', build: 3, reason: 'verify' }))
      writeFileSync(p.old.request, 'now')
      writeFileSync(p.old.marker({ version: '0.3.0', build: 3 }), 'now')
      symlinkSync(join(victim, 'keep.txt'), join(p.old.dir, 'link'))
      p.adopt(false)
      assert.equal(existsSync(p.old.dir), false, JSON.stringify(forged))
      assert.deepEqual(readdirSync(p.now.dir), [], 'nothing carried over')
      mkdirSync(p.old.dir)
    }
    rmSync(p.old.dir, { recursive: true })
    symlinkSync(victim, p.old.dir)
    p.adopt(false)
    assert.equal(lstatSync(p.old.dir, { throwIfNoEntry: false }), undefined)
    assert.deepEqual(readdirSync(victim), ['keep.txt'])
    assert.equal(readFileSync(join(victim, 'keep.txt'), 'utf8'), 'hers')
    rmSync(p.root, { recursive: true, force: true })
  })

  test('an update from a version that kept it there still settles: its helper sees this version start, or goes back when asked', async () => {
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    for (const ask of ['confirm', 'back'] as const) {
      const p = setup(ask)
      const s = siblings(p.target)
      mkdirSync(join(p.target, 'Contents', 'MacOS'), { recursive: true })
      writeFileSync(join(p.target, 'which'), 'old')
      const staged = join(s.stageDir, 'Faro.app')
      mkdirSync(join(staged, 'Contents', 'MacOS'), { recursive: true })
      writeFileSync(join(staged, 'which'), 'new')
      const launches = join(p.root, 'launches')
      const launch = join(p.root, 'launch.sh')
      writeFileSync(launch, `#!/bin/sh\nprintf '%s\\n' "$(cat "$1/which")" >> ${q(launches)}\nexit 0\n`)
      chmodSync(launch, 0o755)
      const log = join(p.root, 'updates.log')
      // The version before, as it updated: its journal and its helper, with its paths in updates/.
      writeFileSync(p.old.journal, JSON.stringify(p.journal))
      const script = installHelperScript({ target: p.target, staged, stageDir: s.stageDir, backup: s.backup, failedApp: s.failed, marker: p.old.marker(N), failedFile: p.old.failed, version: N.version, build: N.build, pid: spawn('/bin/sleep', ['0.3']).pid!, pidFile: p.old.pid, request: p.old.request, executable: 'Faro', launcher: launch, ticks: { quit: 20, settle: 1, start: 120, gone: 2, firstLook: 100 } })
      const done = new Promise<number>((resolve) => spawnHelper(script, { log, pidFile: p.old.pid }).on('exit', (c) => resolve(c ?? -1)))
      for (let i = 0; i < 300 && !(existsSync(launches) && readFileSync(launches, 'utf8').includes('new')); i++) await new Promise((r) => setTimeout(r, 30))
      // This version starts: it takes the state over (the helper is waiting: its folder stays) and says it started, or asks to go back.
      adoptLegacyUpdates({ dataDir: p.data, target: p.target, here: N, keys: [k.publicKey] })
      const j = trustedJournal(p.read(p.now.journal), p.target)
      assert.equal(j?.legacy, true)
      assert.ok(helperAlive(helperFiles(p.data, j).pid), 'the helper of the version before is known to be waiting')
      const helper = helperFiles(p.data, j)
      writeFileSync(ask === 'confirm' ? helper.marker(j!.to) : helper.request, new Date().toISOString())
      assert.equal(await done, 0)
      assert.equal(existsSync(p.old.pid), false, 'the helper ended')
      if (ask === 'confirm') {
        assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'new')
        assert.equal(readFileSync(join(s.backup, 'which'), 'utf8'), 'old', 'the previous version stays beside it')
        assert.match(readFileSync(log, 'utf8'), /Faro 0\.2\.0 started/)
        // Its next start: no helper waits there any more, the folder goes.
        adoptLegacyUpdates({ dataDir: p.data, target: p.target, here: N, keys: [k.publicKey] })
        assert.equal(existsSync(p.old.dir), false)
      } else {
        // Back on the version before, which reads its failure note and its journal where it always did.
        assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
        assert.equal(p.read(p.old.failed).reason, 'rollback')
        assert.deepEqual(p.read(p.old.journal), p.journal)
      }
      rmSync(p.root, { recursive: true, force: true })
    }
  })
})

describe('a helper pid file is believed only for a process that is the helper (audit 3 B107)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-upd-pid-'))
  const pidOf = (name: string, pid: number | undefined) => {
    const f = join(dir, name)
    writeFileSync(f, `${pid}\n`)
    return f
  }

  test('the helper the app starts is alive; an unrelated process that reused its number, or none, is not', async (t) => {
    const helper = spawnHelper('sleep 30; :', { log: join(dir, 'h.log') })
    const stranger = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    t.after(() => {
      helper.kill()
      stranger.kill()
    })
    assert.equal(helperAlive(pidOf('helper.pid', helper.pid)), true)
    assert.equal(helperAlive(pidOf('stranger.pid', stranger.pid)), false, 'a live process that is not an update helper')
    const gone = spawn('/usr/bin/true', { stdio: 'ignore' })
    await new Promise((r) => gone.on('exit', r))
    assert.equal(helperAlive(pidOf('gone.pid', gone.pid)), false)
    assert.equal(helperAlive(join(dir, 'missing.pid')), false)
    assert.ok(HELPER_TAG)
  })

  test('at launch a pid file that names no helper goes; one that names the waiting helper stays', (t) => {
    const helper = spawnHelper('sleep 30; :', { log: join(dir, 'h2.log') })
    t.after(() => helper.kill())
    const stale = pidOf('stale.pid', 2 ** 22 + 12345)
    const live = pidOf('live.pid', helper.pid)
    dropStaleHelperPid(stale)
    dropStaleHelperPid(live)
    dropStaleHelperPid(join(dir, 'never-there.pid'))
    assert.equal(existsSync(stale), false)
    assert.equal(existsSync(live), true)
  })
})

describe('the backup of an update whose journal is dropped because Faro.app was replaced by hand (audit 3 B121)', () => {
  const journal = (root: string) => {
    const backup = join(root, '.Faro-previous.app')
    const stageDir = join(root, '.Faro-update')
    mkdirSync(backup, { recursive: true })
    mkdirSync(stageDir, { recursive: true })
    writeFileSync(join(root, 'install.json'), '{}')
    const j = { from: { version: '0.1.0', build: 1 }, to: { version: '0.2.0', build: 2 }, target: join(root, 'Faro.app'), backup, stageDir, at: '2026-11-10T10:00:00.000Z', confirmedAt: '2026-11-10T10:05:00.000Z' }
    return { j, backup, stageDir, file: join(root, 'install.json') }
  }
  const fresh = () => mkdtempSync(join(tmpdir(), 'faro-upd-retire-'))

  test('a newer copy dragged over it: the journal, the staging folder and the old backup go', () => {
    const root = fresh()
    const x = journal(root)
    const r = retireUpdate(x.j, { journal: x.file, backup: x.backup, here: { version: '0.3.0', build: 3 }, helperWaiting: false })
    assert.equal(r.backupRemoved, true)
    for (const p of [x.file, x.stageDir, x.backup]) assert.equal(existsSync(p), false, p)
  })

  test('the helper went back to the version before, or its helper still waits: the backup stays', () => {
    for (const [here, helperWaiting] of [[{ version: '0.1.0', build: 1 }, false], [{ version: '0.3.0', build: 3 }, true]] as const) {
      const root = fresh()
      const x = journal(root)
      const r = retireUpdate(x.j, { journal: x.file, backup: x.backup, here, helperWaiting })
      assert.equal(r.backupRemoved, false, JSON.stringify([here, helperWaiting]))
      assert.equal(existsSync(x.backup), true)
      assert.equal(existsSync(x.file), false, 'the journal goes in every case')
      assert.equal(existsSync(x.stageDir), false)
    }
  })

  test('no backup folder: nothing else is touched', () => {
    const root = fresh()
    const x = journal(root)
    assert.equal(retireUpdate(x.j, { journal: x.file, backup: null, here: { version: '0.3.0', build: 3 }, helperWaiting: false }).backupRemoved, false)
    assert.equal(existsSync(x.backup), true)
  })
})

test('appBundleOf and siblings', () => {
  assert.equal(appBundleOf('/Applications/Faro.app/Contents/MacOS/Faro'), '/Applications/Faro.app')
  assert.equal(appBundleOf('/usr/local/bin/node'), null)
  assert.deepEqual(siblings('/Applications/Faro.app'), { backup: '/Applications/.Faro-previous.app', stageDir: '/Applications/.Faro-update', failed: '/Applications/.Faro-failed.app' })
})

// ── The install helper (real /bin/sh, in a temp folder) ──────────────────────────────────────────────────

describe('install helper', () => {
  function setup(name: string) {
    const root = mkdtempSync(join(tmpdir(), `faro upd 'helper' ${name}-`))
    const target = join(root, 'Faro.app')
    const s = siblings(target)
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(target, 'which'), 'old')
    const staged = join(s.stageDir, 'Faro.app')
    mkdirSync(join(staged, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(staged, 'which'), 'new')
    const data = join(root, 'data')
    mkdirSync(data)
    return { root, target, staged, ...s, data, marker: join(data, 'started-0.2.0-2'), failedFile: join(data, 'failed.json'), log: join(data, 'updates.log'), launches: join(data, 'launches') }
  }

  /** A launcher that records what it opened; `start` writes the marker like a healthy new version. */
  function launcher(p: ReturnType<typeof setup>, start: boolean) {
    const file = join(p.data, 'launch.sh')
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$(cat "$1/which")" >> '${p.launches.replace(/'/g, `'\\''`)}'\n${start ? `[ "$(cat "$1/which")" = new ] && touch '${p.marker.replace(/'/g, `'\\''`)}'\n` : ''}exit 0\n`)
    chmodSync(file, 0o755)
    return file
  }

  function runHelper(p: ReturnType<typeof setup>, start: boolean, pid: number, ticks = { quit: 20, settle: 2, start: 40, gone: 2, firstLook: 2 }) {
    const script = installHelperScript({ target: p.target, staged: p.staged, stageDir: p.stageDir, backup: p.backup, failedApp: p.failed, marker: p.marker, failedFile: p.failedFile, version: '0.2.0', build: 2, pid, executable: 'Faro', launcher: launcher(p, start), ticks })
    assert.equal(spawnSync('/bin/sh', ['-n'], { input: script }).status, 0)
    // Started the way updater.ts starts it: from memory, its log opened for it.
    return new Promise<number>((resolve) => spawnHelper(script, { log: p.log }).on('exit', (c) => resolve(c ?? -1)))
  }

  const shortLived = () => spawn('/bin/sleep', ['0.6'], { stdio: 'ignore' })

  test('waits for Faro to quit, swaps, opens the new one; once it confirms, the previous version stays beside it', async () => {
    const p = setup('ok')
    const old = shortLived()
    const exitCode = await runHelper(p, true, old.pid!)
    assert.equal(exitCode, 0)
    assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'new')
    // Kept for «Volver a la versión anterior» (updater.ts removes it after KEEP_PREVIOUS_MS).
    assert.equal(readFileSync(join(p.backup, 'which'), 'utf8'), 'old')
    assert.equal(existsSync(p.stageDir), false)
    assert.equal(readFileSync(p.launches, 'utf8'), 'new\n')
    assert.match(readFileSync(p.log, 'utf8'), /Faro 0\.2\.0 started/)
    rmSync(p.root, { recursive: true, force: true })
  })

  test('the new version never starts: the previous one comes back and the failure is noted', async () => {
    const p = setup('rollback')
    const exitCode = await runHelper(p, false, shortLived().pid!)
    assert.equal(exitCode, 0)
    assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
    assert.equal(existsSync(p.backup), false)
    assert.equal(readFileSync(join(p.failed, 'which'), 'utf8'), 'new', 'the newer bundle stays recoverable until the old one can open its data')
    assert.equal(readFileSync(p.launches, 'utf8'), 'new\nold\n')
    const failed = JSON.parse(readFileSync(p.failedFile, 'utf8'))
    assert.deepEqual([failed.version, failed.build, failed.reason], ['0.2.0', 2, 'start'])
    rmSync(p.root, { recursive: true, force: true })
  })

  test('a link put where its files go (the failure note, the log, the pid file) is replaced, never written through', async () => {
    // The data folder is writable from the terminal's box in «Automático»; the helper runs outside every box.
    const p = setup('links')
    const names = ['failed', 'log', 'pid']
    const victims = names.map((n) => {
      const v = join(p.root, `victim-${n}`)
      writeFileSync(v, `hers: ${n}`)
      return v
    })
    const pidFile = join(p.data, 'helper.pid')
    symlinkSync(victims[0]!, p.failedFile)
    symlinkSync(victims[1]!, p.log)
    symlinkSync(victims[2]!, pidFile)
    const script = installHelperScript({ target: p.target, staged: p.staged, stageDir: p.stageDir, backup: p.backup, failedApp: p.failed, marker: p.marker, failedFile: p.failedFile, version: '0.2.0', build: 2, pid: shortLived().pid!, pidFile, executable: 'Faro', launcher: launcher(p, false), ticks: { quit: 20, settle: 2, start: 40, gone: 2, firstLook: 2 } })
    const exitCode = await new Promise<number>((resolve) => spawnHelper(script, { log: p.log, pidFile }).on('exit', (c) => resolve(c ?? -1)))
    assert.equal(exitCode, 0)
    names.forEach((n, i) => assert.equal(readFileSync(victims[i]!, 'utf8'), `hers: ${n}`, n))
    assert.equal(lstatSync(p.failedFile).isSymbolicLink(), false)
    assert.equal(JSON.parse(readFileSync(p.failedFile, 'utf8')).reason, 'start')
    assert.match(readFileSync(p.log, 'utf8'), /did not start; going back/)
    assert.equal(existsSync(pidFile), false)
    assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
    rmSync(p.root, { recursive: true, force: true })
  })

  test('Faro does not quit: nothing is touched', async () => {
    const p = setup('stuck')
    const stuck = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    try {
      const exitCode = await runHelper(p, true, stuck.pid!, { quit: 2, settle: 1, start: 4, gone: 1, firstLook: 1 })
      assert.equal(exitCode, 1)
      assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
      assert.equal(existsSync(p.launches), false)
      assert.equal(existsSync(p.stageDir), false)
    } finally {
      stuck.kill()
      rmSync(p.root, { recursive: true, force: true })
    }
  })
})

// ── docs/profundidad/05: going back, where releases come from, who may sign ──────────────────────────────────

describe('going back (U3)', () => {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

  function setup(name: string) {
    const root = mkdtempSync(join(tmpdir(), `faro back ${name}-`))
    const target = join(root, 'Faro.app')
    const s = siblings(target)
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(target, 'which'), 'old')
    const staged = join(s.stageDir, 'Faro.app')
    mkdirSync(join(staged, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(staged, 'which'), 'new')
    const data = join(root, 'data')
    mkdirSync(data)
    const exec = join(target, 'Contents', 'MacOS', 'Faro')
    return { root, target, staged, ...s, data, exec, marker: join(data, 'started-0.2.0-2'), failedFile: join(data, 'failed.json'), log: join(data, 'updates.log'), launches: join(data, 'launches'), pidFile: join(data, 'helper.pid'), request: join(data, 'rollback-request') }
  }

  /**
   * A launcher that records what it opened. `hang`: the new version stays running and never confirms (a process
   * whose executable path is the app's, as Electron's is: `exec -a`), like one stuck in «Faro no pudo arrancar».
   */
  function launcher(p: ReturnType<typeof setup>, mode: 'hang' | 'quit') {
    const file = join(p.data, 'launch.sh')
    const hang = `[ "$(cat "$1/which")" = new ] && (exec -a ${q(p.exec)} /bin/sleep 600 &)\n`
    writeFileSync(file, `#!/bin/bash\nprintf '%s\\n' "$(cat "$1/which")" >> ${q(p.launches)}\n${mode === 'hang' ? hang : ''}exit 0\n`)
    chmodSync(file, 0o755)
    return file
  }

  /** Started the way updater.ts starts a helper: from memory (sh -c), its log and pid file written for it. */
  const exitOf = (script: string, p: { log: string; pidFile?: string }) => {
    assert.equal(spawnSync('/bin/sh', ['-n'], { input: script }).status, 0)
    return new Promise<number>((resolve) => spawnHelper(script, { log: p.log, pidFile: p.pidFile }).on('exit', (c) => resolve(c ?? -1)))
  }
  /** Only this test's own fake app: the comparison is by the exact executable path inside its temp folder. */
  const running = (p: ReturnType<typeof setup>) => execFileSync('/bin/ps', ['-axo', 'comm=']).toString().split('\n').some((c) => c.trim() === p.exec)

  test('a new version that stays running without confirming is closed, and the previous one comes back («hung»)', async () => {
    const p = setup('hung')
    const old = spawn('/bin/sleep', ['0.6'], { stdio: 'ignore' })
    const script = installHelperScript({ target: p.target, staged: p.staged, stageDir: p.stageDir, backup: p.backup, failedApp: p.failed, marker: p.marker, failedFile: p.failedFile, version: '0.2.0', build: 2, pid: old.pid!, pidFile: p.pidFile, request: p.request, executable: 'Faro', launcher: launcher(p, 'hang'), ticks: { quit: 20, settle: 2, start: 12, gone: 2, firstLook: 2, stop: 6 } })
    try {
      assert.equal(await exitOf(script, p), 0)
      assert.equal(running(p), false, 'the hung new version was closed')
      assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
      assert.equal(readFileSync(p.launches, 'utf8'), 'new\nold\n')
      const failed = JSON.parse(readFileSync(p.failedFile, 'utf8'))
      assert.deepEqual([failed.version, failed.build, failed.reason], ['0.2.0', 2, 'hung'])
      assert.match(readFileSync(p.log, 'utf8'), /running but never confirmed; closing it and going back[\s\S]*previous version restored/)
      assert.equal(existsSync(p.pidFile), false, 'the helper’s pid file goes with it')
    } finally {
      try {
        execFileSync('/usr/bin/pkill', ['-KILL', '-f', p.exec])
      } catch {}
      rmSync(p.root, { recursive: true, force: true })
    }
  })

  test('the new version asks to go back («Volver a la …» in its startup dialog): the helper does it («rollback»)', async () => {
    const p = setup('asked')
    const old = spawn('/bin/sleep', ['0.6'], { stdio: 'ignore' })
    const script = installHelperScript({ target: p.target, staged: p.staged, stageDir: p.stageDir, backup: p.backup, failedApp: p.failed, marker: p.marker, failedFile: p.failedFile, version: '0.2.0', build: 2, pid: old.pid!, pidFile: p.pidFile, request: p.request, executable: 'Faro', launcher: launcher(p, 'hang'), ticks: { quit: 20, settle: 2, start: 200, gone: 2, firstLook: 2, stop: 6 } })
    const done = exitOf(script, p)
    try {
      // While it waits for the new version, the helper is known by its pid file; the request is a file.
      for (let i = 0; i < 100 && !existsSync(p.pidFile); i++) await new Promise((r) => setTimeout(r, 30))
      assert.ok(existsSync(p.pidFile))
      for (let i = 0; i < 100 && !running(p); i++) await new Promise((r) => setTimeout(r, 30))
      writeFileSync(p.request, new Date().toISOString())
      assert.equal(await done, 0)
      assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
      assert.equal(JSON.parse(readFileSync(p.failedFile, 'utf8')).reason, 'rollback')
      assert.equal(running(p), false)
    } finally {
      try {
        execFileSync('/usr/bin/pkill', ['-KILL', '-f', p.exec])
      } catch {}
      rmSync(p.root, { recursive: true, force: true })
    }
  })

  test('«Volver a la versión anterior» after a good update: the rollback helper puts the kept version back', async () => {
    const p = setup('later')
    // After a confirmed update: the new app in place, the previous one kept beside it, the journal still there.
    rmSync(p.stageDir, { recursive: true, force: true })
    execFileSync('/bin/mv', [p.target, p.backup])
    mkdirSync(join(p.target, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(p.target, 'which'), 'new')
    const journal = join(p.data, 'install.json')
    writeFileSync(journal, '{}')
    const faro = spawn('/bin/sleep', ['0.6'], { stdio: 'ignore' })
    const script = rollbackHelperScript({ target: p.target, backup: p.backup, failedApp: p.failed, failedFile: p.failedFile, journal, version: '0.2.0', build: 2, pid: faro.pid!, executable: 'Faro', launcher: launcher(p, 'quit'), ticks: { quit: 20, settle: 2, stop: 4 } })
    assert.equal(await exitOf(script, { log: p.log }), 0)
    assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
    assert.equal(existsSync(p.backup), false)
    assert.equal(readFileSync(join(p.failed, 'which'), 'utf8'), 'new', 'the newer bundle stays recoverable until the old one can open its data')
    assert.equal(existsSync(journal), false)
    assert.deepEqual(JSON.parse(readFileSync(p.failedFile, 'utf8')).reason, 'rollback')
    assert.equal(readFileSync(p.launches, 'utf8'), 'old\n')
    assert.match(readFileSync(p.log, 'utf8'), /previous version restored/)
    // Nothing to go back to: nothing is touched, Faro opens again.
    const p2 = setup('none')
    rmSync(p2.backup, { recursive: true, force: true })
    const script2 = rollbackHelperScript({ target: p2.target, backup: p2.backup, failedApp: p2.failed, failedFile: p2.failedFile, journal: join(p2.data, 'install.json'), version: '0.2.0', build: 2, pid: spawn('/bin/sleep', ['0.3']).pid!, executable: 'Faro', launcher: launcher(p2, 'quit'), ticks: { quit: 20, settle: 1, stop: 2 } })
    assert.equal(await exitOf(script2, { log: p2.log }), 1)
    assert.equal(readFileSync(join(p2.target, 'which'), 'utf8'), 'old')
    assert.equal(existsSync(p2.failedFile), false)
    rmSync(p.root, { recursive: true, force: true })
    rmSync(p2.root, { recursive: true, force: true })
  })
})

test('install.json is believed only when the folders it names are the running app’s own', () => {
  // The data folder is writable from the terminal’s box in «Automático»: a forged journal must not get the main
  // process (outside every box) to delete a folder of its choosing, nor put another app in Faro’s place.
  const target = '/Users/p/Applications/Faro.app'
  const own = siblings(target)
  const good = { from: { version: '0.1.0', build: 1 }, to: { version: '0.2.0', build: 2 }, target, backup: own.backup, stageDir: own.stageDir, at: '2026-11-13T10:00:00.000Z' }
  assert.deepEqual(trustedJournal(good, target), good)
  assert.deepEqual(trustedJournal({ ...good, confirmedAt: '2026-11-13T10:05:00.000Z' }, target)?.confirmedAt, '2026-11-13T10:05:00.000Z')
  const data = '/Users/p/Library/Application Support/Faro'
  for (const forged of [
    { ...good, stageDir: `${data}/backups/..` },
    { ...good, stageDir: '/Users/p/Library/Keychains/..' },
    { ...good, stageDir: `${dirname(target)}/.x` },
    { ...good, stageDir: `${own.stageDir}/../..` },
    { ...good, backup: '/Users/p/Downloads/.Faro-old.app' },
    { ...good, backup: `${own.backup}/../.Faro-previous.app/..` },
    { ...good, target: '/Applications/Faro.app' },
    { ...good, to: { version: '0.2.0', build: '2' } },
    { ...good, from: null },
    { ...good, confirmedAt: 'not a date' },
  ])
    assert.equal(trustedJournal(forged, target), null, JSON.stringify(forged))
  // Outside an app bundle (development) there is no journal to believe; nor one that is not an object.
  assert.equal(trustedJournal(good, null), null)
  for (const raw of [null, 'x', [good], 3]) assert.equal(trustedJournal(raw, target), null)
})

describe('where releases come from (U1, U2)', () => {
  const k = keyPair()
  const respond = (body: string | Buffer, status = 200) => new Response(typeof body === 'string' ? body : new Uint8Array(body), { status })
  function feed(repo: string, m: Manifest) {
    const api = `https://api.github.com/repos/${repo}`
    const dl = `https://github.com/${repo}/releases/download/v${m.version}`
    const { bytes, sig } = signed(m, k.privateKey)
    return {
      [`${api}/releases/latest`]: () => respond(JSON.stringify({ tag_name: `v${m.version}`, assets: [{ name: MANIFEST_NAME, browser_download_url: `${dl}/${MANIFEST_NAME}` }, { name: SIGNATURE_NAME, browser_download_url: `${dl}/${SIGNATURE_NAME}` }] })),
      [`${dl}/${MANIFEST_NAME}`]: () => respond(bytes),
      [`${dl}/${SIGNATURE_NAME}`]: () => respond(sig),
    }
  }
  const fetchOf = (routes: Record<string, () => Response>, seen: string[] = []): Fetch => async (url) => (seen.push(url), routes[url]?.() ?? respond('Not Found', 404))

  test('updates/source.json is believed only with the signed manifest that announced the move (audit 2 A077)', async () => {
    const announcing = manifest({ movedTo: 'luumlabs/new-home' } as Partial<Manifest>)
    const r = await fetchFromSources(['luumlabs/faro'], { keys: [k.publicKey], userAgent: 't', fetch: fetchOf(feed('luumlabs/faro', announcing)) })
    assert.ok(r.signed, 'the feed hands over what it verified')
    const file = { repo: 'luumlabs/new-home', from: 'luumlabs/faro', at: 'now', manifest: r.signed!.manifest, signature: r.signed!.signature }
    assert.equal(movedSource(file, [k.publicKey]), 'luumlabs/new-home')
    // Anything that could write the data folder wrote only the repo name: ignored, the build's repos are used.
    assert.equal(movedSource({ repo: 'torvalds/linux' }, [k.publicKey]), undefined)
    assert.equal(movedSource({ ...file, repo: 'torvalds/linux' }, [k.publicKey]), undefined, 'a signed manifest for another repo')
    // A genuine manifest that does not announce a move, a changed manifest, another key's signature, and a repo that is not one.
    const plain = signed(manifest(), k.privateKey)
    assert.equal(movedSource({ ...file, manifest: plain.bytes.toString(), signature: plain.sig }, [k.publicKey]), undefined)
    assert.equal(movedSource({ ...file, manifest: file.manifest.replace('0.2.0', '0.2.1') }, [k.publicKey]), undefined)
    assert.equal(movedSource(file, [keyPair().publicKey]), undefined)
    assert.equal(movedSource({ ...file, repo: '../x' }, [k.publicKey]), undefined)
    for (const raw of [null, 'x', [], 3]) assert.equal(movedSource(raw, [k.publicKey]), undefined)
  })

  test('a repo that cannot be read hands over to the next; the first readable one answers', async () => {
    // Copies built before releases settled in luumlabs/faro carry luumlabs/faro-releases first, which does not exist.
    const seen: string[] = []
    const r = await fetchFromSources(['luumlabs/faro-releases', 'luumlabs/faro'], { keys: [k.publicKey], userAgent: 't', fetch: fetchOf(feed('luumlabs/faro', manifest()), seen) })
    assert.equal(r.repo, 'luumlabs/faro')
    assert.equal(r.manifest?.version, '0.2.0')
    assert.ok(seen[0]!.includes('faro-releases'))
    // All unreadable: the plain words of the first.
    const none = await fetchFromSources(['a/b', 'c/d'], { keys: [k.publicKey], userAgent: 't', fetch: fetchOf({}) }).catch((e) => e)
    assert.deepEqual([none.code, none.message], ['private', NOT_PUBLISHED])
    // Any other answer is final: a tampered manifest on the first repo is never «fixed» by asking the second.
    const evil = keyPair()
    const bad = { ...feed('a/b', manifest()), ...(() => {
      const { bytes, sig } = signed(manifest(), evil.privateKey)
      return { 'https://github.com/a/b/releases/download/v0.2.0/latest-mac.json': () => respond(bytes), 'https://github.com/a/b/releases/download/v0.2.0/latest-mac.json.sig': () => respond(sig) }
    })() }
    assert.equal(await code(fetchFromSources(['a/b', 'luumlabs/faro'], { keys: [k.publicKey], userAgent: 't', fetch: fetchOf({ ...feed('luumlabs/faro', manifest()), ...bad }) })), 'signature')
  })

  test('a signed manifest can say where releases move (movedTo); a bad value is refused', () => {
    assert.equal(parseManifest({ ...manifest(), movedTo: 'luumlabs/faro-mac' }).movedTo, 'luumlabs/faro-mac')
    assert.equal(parseManifest(manifest()).movedTo, undefined)
    assert.equal(codeSync(() => parseManifest({ ...manifest(), movedTo: 'https://evil.example/x' })), 'manifest')
    assert.equal(codeSync(() => parseManifest({ ...manifest(), movedTo: '../x' })), 'manifest')
  })
})

test('who may sign a new version: an Apple certificate of the same team for this app (U5)', () => {
  assert.equal(teamRequirement('com.faro.desktop', 'ABCDE12345'), 'identifier "com.faro.desktop" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"')
  // Nothing from outside can be smuggled into the requirement.
  assert.equal(codeSync(() => teamRequirement('com.faro.desktop" or anchor apple', 'ABCDE12345')), 'signer')
  assert.equal(codeSync(() => teamRequirement('com.faro.desktop', 'X" or true')), 'signer')
})

test('FARO_UPDATE_REPO replaces the release sources in development only (audit 2026-11-10)', () => {
  const built = ['luum/faro-releases', 'not a repo', undefined, 'luum/faro']
  // The packaged app: whatever its environment says, the announced move first, then what the build carries.
  assert.deepEqual(updateSources({ packaged: true, override: 'someone/empty', moved: 'luum/new-home', built }), { repos: ['luum/new-home', 'luum/faro-releases', 'luum/faro'], overridden: false })
  assert.deepEqual(updateSources({ packaged: true, override: 'someone/empty', built }), { repos: ['luum/faro-releases', 'luum/faro'], overridden: false })
  // Development: the override alone (and the move a manifest announces is then not remembered: updater.ts).
  assert.deepEqual(updateSources({ packaged: false, override: 'me/fake-releases', moved: 'luum/new-home', built }), { repos: ['me/fake-releases'], overridden: true })
  assert.deepEqual(updateSources({ packaged: false, override: '', moved: 'luum/new-home', built }), { repos: ['luum/new-home', 'luum/faro-releases', 'luum/faro'], overridden: false })
  // A remembered move that is not a repo is ignored; the same repo twice is asked once.
  assert.deepEqual(updateSources({ packaged: true, moved: '../etc', built: ['luum/faro', 'luum/faro'] }), { repos: ['luum/faro'], overridden: false })
})

test('Faro offers to move itself only from where a download leaves it', async () => {
  const { leftWhereItLanded } = await import('../src/update-core.ts')
  const home = '/Users/ella'
  // The temporary copy macOS runs a just-downloaded app from, the Downloads folder itself, a disk image.
  assert.equal(leftWhereItLanded('/private/var/folders/xy/T/AppTranslocation/0B1C/d/Faro.app', home), true)
  assert.equal(leftWhereItLanded('/Users/ella/Downloads/Faro.app', home), true)
  assert.equal(leftWhereItLanded('/Volumes/Faro/Faro.app', home), true)
  // Applications, hers or the Mac's, and any folder she chose: left alone.
  assert.equal(leftWhereItLanded('/Applications/Faro.app', home), false)
  assert.equal(leftWhereItLanded('/Users/ella/Applications/Faro.app', home), false)
  assert.equal(leftWhereItLanded('/Users/ella/Desktop/faro/desktop/release/Faro.app', home), false)
  // Another person's Downloads is not hers.
  assert.equal(leftWhereItLanded('/Users/otra/Downloads/Faro.app', home), false)
})

test('under /Volumes only a disk image is «where it landed»: an external disk she can write to is where she keeps Faro', async () => {
  const { leftWhereItLanded } = await import('../src/update-core.ts')
  const home = '/Users/ella'
  const seen: string[] = []
  // A mounted disk image is read-only: Faro cannot update itself there and it goes away with the image.
  assert.equal(leftWhereItLanded('/Volumes/Faro 1.2/Faro.app', home, (folder) => (seen.push(folder), false)), true)
  assert.deepEqual(seen, ['/Volumes/Faro 1.2'], 'it looks at the volume\'s own folder, not at her home')
  // An external SSD she writes to is a place of her own: no question at launch.
  assert.equal(leftWhereItLanded('/Volumes/SSD/Apps/Faro.app', home, () => true), false)
  // Downloads and the translocated copy do not depend on that lookup.
  assert.equal(leftWhereItLanded('/Users/ella/Downloads/Faro.app', home, () => true), true)
  assert.equal(leftWhereItLanded('/private/var/folders/xy/T/AppTranslocation/0B1C/d/Faro.app', home, () => true), true)
})

test('the update helper keeps the display on while it works only when Faro was keeping it on (or the Mac locks mid-update)', () => {
  const base = { target: '/A/Faro.app', staged: '/S/Faro.app', stageDir: '/S', backup: '/B', failedApp: '/F', marker: '/M', failedFile: '/FF', version: '0.2.0', build: 2, pid: 1, executable: 'Faro' }
  const held = installHelperScript({ ...base, holdDisplay: true }), not = installHelperScript(base)
  assert.match(held, /^\/usr\/bin\/caffeinate -d -i -w \$\$ >\/dev\/null 2>&1 &$/m, 'tied to the helper: it ends with it')
  assert.doesNotMatch(not, /caffeinate/)
  for (const script of [held, not]) assert.equal(spawnSync('/bin/sh', ['-n'], { input: script }).status, 0)
})
