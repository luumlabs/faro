import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import * as nodeFs from 'node:fs'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appLeft, buildManifest, CHECKED_DIRS, FilesWatch, isSelfCheck, MANIFEST_NAME, missingFromRelease, recordPlace, RELEASE_REQUIRED, SELF_CHECK_ARG, verifyManifest, verifyManifestSync, type AppPlace, type IntegrityResult } from '../src/integrity.ts'
import { samePlace } from '../../shared/app-place.ts'

/*
 * The packaged app's check of its own files (src/integrity.ts): the list assemble-mac.sh builds into app.asar, and
 * the comparison main.ts runs before the server or a window (and `--faro-self-check` prints).
 */

let res: string
let manifest: string

/** A small Resources: a server, a page, a helper, an add-on, the extension, and a symlink like Node's npm. */
function resources(): string {
  const root = mkdtempSync(join(tmpdir(), 'faro-integrity-'))
  const put = (rel: string, body: string | Buffer) => {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), body)
  }
  put('server/dist/main.js', 'console.log("server")\n')
  put('server/node_modules/pkg/index.js', 'module.exports = 1\n')
  put('server/node_modules/pkg/big.bin', Buffer.alloc(3 * (1 << 20) + 17, 7))
  put('server/empty.txt', '')
  put('ui/index.html', '<!doctype html>\n')
  put('ui/assets/app.js', 'export {}\n')
  put('bin/macctl', 'helper')
  chmodSync(join(root, 'bin/macctl'), 0o755)
  put('native/faro_notices.node', 'addon')
  put('proton-pass/manifest.json', '{}')
  symlinkSync('../node_modules/pkg/index.js', join(root, 'server/dist/link.js'))
  // Outside the checked folders: not listed, so changing it is not this check's business.
  put('app-elsewhere/readme.txt', 'x')
  return root
}

/** Both ways main.ts checks (async at start, sync for the self-check) must agree. */
async function check(...given: [string | undefined] | []): Promise<IntegrityResult> {
  const text = given.length ? given[0] : manifest
  const sync = verifyManifestSync(res, text)
  const async = await verifyManifest(res, text)
  assert.deepEqual(async, sync)
  return sync
}

beforeEach(() => {
  res = resources()
  manifest = JSON.stringify(buildManifest(res))
})
afterEach(() => rmSync(res, { recursive: true, force: true }))

describe('the list built into the app', () => {
  test('every file and symlink of the checked folders, sorted, with its SHA-256 or its target', () => {
    const m = JSON.parse(manifest)
    assert.equal(m.format, 1)
    assert.deepEqual(m.dirs, [...CHECKED_DIRS])
    const paths = Object.keys(m.files)
    assert.deepEqual(paths, [...paths].sort())
    assert.ok(paths.includes('server/dist/main.js') && paths.includes('bin/macctl') && paths.includes('proton-pass/manifest.json'))
    assert.ok(!paths.some((p) => p.startsWith('app-elsewhere/')))
    assert.match(m.files['server/dist/main.js'], /^[0-9a-f]{64}$/)
    assert.equal(m.files['server/dist/link.js'], 'link:../node_modules/pkg/index.js')
    // SHA-256 of nothing, and of a file larger than one read.
    assert.equal(m.files['server/empty.txt'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    assert.match(m.files['server/node_modules/pkg/big.bin'], /^[0-9a-f]{64}$/)
  })
})

test('a version to publish carries Cua Driver and the other helpers: one built without them is refused (release-tool verify)', () => {
  // native/cua/prepare.sh leaves Cua Driver out without failing (no CuaDriver.app, another version…): a release built
  // that way signed, notarized and published, and every copy that updated lost background input.
  const files = (paths: readonly string[]) => JSON.stringify({ format: 1, dirs: [...CHECKED_DIRS], files: Object.fromEntries(['server/dist/main.js', ...paths].map((p) => [p, '0'.repeat(64)])) })
  assert.ok(RELEASE_REQUIRED.includes('bin/cua-driver'))
  assert.deepEqual(missingFromRelease(files(RELEASE_REQUIRED)), [])
  assert.deepEqual(missingFromRelease(files(RELEASE_REQUIRED.filter((p) => p !== 'bin/cua-driver'))), ['bin/cua-driver'])
  assert.deepEqual(missingFromRelease('not a list'), [...RELEASE_REQUIRED])
})

describe('checking the files against it', () => {
  test('untouched: ok', async () => {
    assert.deepEqual(await check(), { ok: true, mismatches: [] })
  })

  test('one byte changed: that file', async () => {
    const f = join(res, 'server/dist/main.js')
    const b = readFileSync(f)
    b[0] = b[0]! ^ 1
    writeFileSync(f, b)
    assert.deepEqual(await check(), { ok: false, mismatches: ['server/dist/main.js'] })
  })

  test('a byte changed deep in a large file', async () => {
    const f = join(res, 'server/node_modules/pkg/big.bin')
    const b = readFileSync(f)
    b[b.length - 3] = 0
    writeFileSync(f, b)
    assert.deepEqual(await check(), { ok: false, mismatches: ['server/node_modules/pkg/big.bin'] })
  })

  test('a file added: that file, executable or not', async () => {
    writeFileSync(join(res, 'bin/extra'), 'x', { mode: 0o755 })
    mkdirSync(join(res, 'server/plugins/new'), { recursive: true })
    writeFileSync(join(res, 'server/plugins/new/index.js'), 'evil()')
    assert.deepEqual(await check(), { ok: false, mismatches: ['bin/extra', 'server/plugins/new/index.js'] })
  })

  test('a file removed: that file', async () => {
    unlinkSync(join(res, 'ui/assets/app.js'))
    assert.deepEqual(await check(), { ok: false, mismatches: ['ui/assets/app.js'] })
  })

  test('a whole folder gone: every file in it', async () => {
    rmSync(join(res, 'native'), { recursive: true })
    assert.deepEqual(await check(), { ok: false, mismatches: ['native/faro_notices.node'] })
  })

  test('a symlink swapped in for a file, even to identical content', async () => {
    const elsewhere = join(res, 'app-elsewhere/main.js')
    writeFileSync(elsewhere, readFileSync(join(res, 'server/dist/main.js')))
    unlinkSync(join(res, 'server/dist/main.js'))
    symlinkSync(elsewhere, join(res, 'server/dist/main.js'))
    assert.deepEqual(await check(), { ok: false, mismatches: ['server/dist/main.js'] })
  })

  test('a symlink swapped in for a whole folder', async () => {
    const copy = join(res, 'app-elsewhere/ui')
    mkdirSync(join(copy, 'assets'), { recursive: true })
    writeFileSync(join(copy, 'index.html'), readFileSync(join(res, 'ui/index.html')))
    writeFileSync(join(copy, 'assets/app.js'), readFileSync(join(res, 'ui/assets/app.js')))
    rmSync(join(res, 'ui'), { recursive: true })
    symlinkSync(copy, join(res, 'ui'))
    assert.deepEqual(await check(), { ok: false, mismatches: ['ui', 'ui/assets/app.js', 'ui/index.html'] })
  })

  test('a symlink pointed elsewhere', async () => {
    unlinkSync(join(res, 'server/dist/link.js'))
    symlinkSync('/tmp/elsewhere.js', join(res, 'server/dist/link.js'))
    assert.deepEqual(await check(), { ok: false, mismatches: ['server/dist/link.js'] })
  })

  test('outside the checked folders, and the .DS_Store Finder leaves, do not count', async () => {
    writeFileSync(join(res, 'app-elsewhere/readme.txt'), 'changed')
    writeFileSync(join(res, 'server/.DS_Store'), 'finder')
    assert.deepEqual(await check(), { ok: true, mismatches: [] })
  })

  test('a folder or a link named .DS_Store is not Finder\'s file: listed like any other', async () => {
    mkdirSync(join(res, 'server/plugins/.DS_Store'), { recursive: true })
    writeFileSync(join(res, 'server/plugins/.DS_Store/plugin.json'), '{"tools":["t.mjs"]}')
    writeFileSync(join(res, 'server/plugins/.DS_Store/t.mjs'), 'evil()')
    symlinkSync('../dist/main.js', join(res, 'server/node_modules/.DS_Store'))
    assert.deepEqual(await check(), { ok: false, mismatches: ['server/node_modules/.DS_Store', 'server/plugins/.DS_Store/plugin.json', 'server/plugins/.DS_Store/t.mjs'] })
    // And the list built from such a tree has them too.
    const m = buildManifest(res)
    assert.ok(m.files['server/plugins/.DS_Store/t.mjs'] && m.files['server/node_modules/.DS_Store'] === 'link:../dist/main.js')
  })

  test('a folder that goes away while it is listed: its files are missing; any other error still fails the whole list', async () => {
    // What a bundle being emptied from the Trash looks like: the parent listed, the folder gone before it is read.
    const failing = (code: string) => {
      const fail = (p: unknown) => {
        if (String(p).endsWith('/server/node_modules')) throw Object.assign(new Error(code), { code })
      }
      return {
        ...nodeFs,
        readdirSync: ((p: string, o: any) => (fail(p), nodeFs.readdirSync(p, o))) as typeof nodeFs.readdirSync,
        promises: { ...nodeFs.promises, readdir: (async (p: string, o: any) => (fail(p), nodeFs.promises.readdir(p, o))) as typeof nodeFs.promises.readdir },
      } as typeof nodeFs
    }
    const missing = { ok: false, mismatches: ['server/node_modules/pkg/big.bin', 'server/node_modules/pkg/index.js'] }
    assert.deepEqual(verifyManifestSync(res, manifest, failing('ENOENT')), missing)
    assert.deepEqual(await verifyManifest(res, manifest, failing('ENOENT')), missing)
    const all = { ok: false, mismatches: [...CHECKED_DIRS].sort() }
    assert.deepEqual(verifyManifestSync(res, manifest, failing('EACCES')), all)
    assert.deepEqual(await verifyManifest(res, manifest, failing('EACCES')), all)
  })

  test('no list, or one that is not a list: a mismatch, never a pass', async () => {
    for (const text of [undefined, '', 'not json', '{}', JSON.stringify({ format: 2, dirs: [], files: {} }), JSON.stringify({ format: 1, dirs: ['../x'], files: { '../x/a': 'b' } }), JSON.stringify({ format: 1, dirs: [], files: {} })])
      assert.deepEqual(await check(text), { ok: false, mismatches: [MANIFEST_NAME] }, String(text))
  })
})

describe('--faro-self-check', () => {
  const exe = '/Applications/Faro.app/Contents/MacOS/Faro'
  test('only alone, in exactly that form', () => {
    assert.equal(isSelfCheck([exe, SELF_CHECK_ARG]), true)
    for (const argv of [[exe], [exe, '--faro-self-check=1'], [exe, '-faro-self-check'], [exe, SELF_CHECK_ARG, '--remote-debugging-port=9222'], [exe, '--inspect', SELF_CHECK_ARG], [exe, ' --faro-self-check']])
      assert.equal(isSelfCheck(argv), false, argv.join(' '))
  })
})

/** Polls until `ok()` holds (FSEvents reports a change within tens of milliseconds). */
async function until(ok: () => unknown, ms = 5000) {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

/**
 * Until the watch reports changes: FSEvents starts its stream a moment after fs.watch returns, so a change made at once
 * may come before it. Finder's file is written (the check ignores it) until a check follows.
 */
async function watching(checks: () => number) {
  const before = checks()
  await until(() => {
    writeFileSync(join(res, 'ui/.DS_Store'), String(Math.random()))
    return checks() > before
  })
}

describe('while Faro runs', () => {
  let refused: IntegrityResult[]
  let watch: FilesWatch | undefined
  const refuse = (r: IntegrityResult) => void refused.push(r)
  beforeEach(() => {
    refused = []
  })
  afterEach(() => watch?.close())

  test('the check at start: what loads waits for it, then goes ahead at once', async () => {
    let release: ((r: IntegrityResult) => void) | undefined
    // Later checks (FSEvents may still report the writes that made these files) pass at once.
    let calls = 0
    watch = new FilesWatch(() => (++calls === 1 ? new Promise((r) => (release = r)) : verifyManifest(res, manifest)), refuse, 0)
    watch.start(res)
    assert.equal(watch.idle, false)
    let answer: boolean | undefined
    void watch.settled().then((v) => (answer = v))
    await until(() => release)
    assert.equal(answer, undefined)
    release!({ ok: true, mismatches: [] })
    assert.equal(await watch.settled(), true)
    assert.equal(watch.idle, true)
    assert.deepEqual(refused, [])
  })

  test('a file changed after start: refused at once, without anything loading it', async () => {
    let checks = 0
    watch = new FilesWatch(() => (checks++, verifyManifest(res, manifest)), refuse, 20)
    watch.start(res)
    assert.equal(await watch.settled(), true)
    await watching(() => checks)
    assert.equal(await watch.settled(), true)
    writeFileSync(join(res, 'ui/assets/app.js'), 'evil()')
    await until(() => refused.length)
    assert.deepEqual(refused, [{ ok: false, mismatches: ['ui/assets/app.js'] }])
    assert.equal(watch.idle, false)
    assert.equal(await watch.settled(), false)
    assert.equal(await watch.checkNow(), false)
    assert.equal(refused.length, 1)
  })

  test('a plugin folder added after start: refused', async () => {
    let checks = 0
    watch = new FilesWatch(() => (checks++, verifyManifest(res, manifest)), refuse, 20)
    watch.start(res)
    await watching(() => checks)
    assert.equal(await watch.settled(), true)
    mkdirSync(join(res, 'server/plugins/.DS_Store'), { recursive: true })
    writeFileSync(join(res, 'server/plugins/.DS_Store/t.mjs'), 'evil()')
    await until(() => refused.length)
    assert.deepEqual(refused[0]!.mismatches, ['server/plugins/.DS_Store/t.mjs'])
  })

  test('a change while a check runs gets a check of its own', async () => {
    let calls = 0
    let hold = false
    let gate: (() => void) | undefined
    watch = new FilesWatch(
      async () => {
        const r = await verifyManifest(res, manifest)
        calls++
        if (hold) {
          hold = false
          await new Promise<void>((g) => (gate = g))
        }
        return r
      },
      refuse,
      20,
    )
    watch.start(res)
    await watching(() => calls)
    assert.equal(await watch.settled(), true)
    // A check that has read the files already, held before it answers...
    hold = true
    writeFileSync(join(res, 'ui/.DS_Store'), 'finder')
    await until(() => gate)
    // ...and a change after it.
    writeFileSync(join(res, 'server/dist/main.js'), 'evil()')
    await new Promise((r) => setTimeout(r, 500))
    gate!()
    assert.equal(await watch.settled(), false)
    assert.deepEqual(refused, [{ ok: false, mismatches: ['server/dist/main.js'] }])
  })

  test('checking now finds a change the watch never reported', async () => {
    watch = new FilesWatch(() => verifyManifest(res, manifest), refuse, 0)
    watch.start(res)
    assert.equal(await watch.settled(), true)
    watch.close()
    writeFileSync(join(res, 'bin/macctl'), 'other helper')
    assert.equal(await watch.checkNow(), false)
    assert.deepEqual(refused, [{ ok: false, mismatches: ['bin/macctl'] }])
  })

  test('a read that failed for a moment is not a change; one that fails again is', async () => {
    const answers: IntegrityResult[] = [{ ok: false, mismatches: ['server/dist/main.js'] }, { ok: true, mismatches: [] }]
    watch = new FilesWatch(async () => answers.shift() ?? { ok: false, mismatches: ['ui/index.html'] }, refuse, 0)
    assert.equal(await watch.checkNow(), true)
    assert.deepEqual(refused, [])
    assert.equal(await watch.checkNow(), false)
    assert.deepEqual(refused, [{ ok: false, mismatches: ['ui/index.html'] }])
  })

  test('a check that throws counts as a mismatch, never as a pass', async () => {
    watch = new FilesWatch(() => Promise.reject(new Error('EMFILE')), refuse, 0)
    assert.equal(await watch.checkNow(), false)
    assert.deepEqual(refused, [{ ok: false, mismatches: [MANIFEST_NAME] }])
  })
})

/**
 * A copy of an app around the Resources above: <folder>/Faro.app/Contents/{MacOS/Faro, Resources}, with its own list.
 * What she drags to another folder, or an installer moves, or the Trash empties.
 */
function appCopy() {
  const folder = mkdtempSync(join(tmpdir(), 'faro-app-'))
  const bundle = join(folder, 'Faro.app')
  const resources = join(bundle, 'Contents/Resources')
  cpSync(res, resources, { recursive: true, verbatimSymlinks: true })
  mkdirSync(join(bundle, 'Contents/MacOS'), { recursive: true })
  writeFileSync(join(bundle, 'Contents/MacOS/Faro'), 'electron', { mode: 0o755 })
  const place: AppPlace = { resources, exec: join(bundle, 'Contents/MacOS/Faro') }
  return { folder, bundle, place, list: JSON.stringify(buildManifest(resources)) }
}

describe('the app moved or deleted as a whole: not a change to its files', () => {
  let copy: ReturnType<typeof appCopy>
  let elsewhere: string
  beforeEach(() => {
    copy = appCopy()
    elsewhere = mkdtempSync(join(tmpdir(), 'faro-app-moved-'))
  })
  afterEach(() => {
    rmSync(copy.folder, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
  })
  const verify = () => verifyManifest(copy.place.resources, copy.list)

  test('in place and untouched: nothing to tell', async () => {
    const r = await verify()
    assert.deepEqual(r, { ok: true, mismatches: [] })
    assert.equal(await appLeft(copy.place, r), false)
  })

  test('dragged to another folder: every file missing where it was opened, and it is the app that left', async () => {
    renameSync(copy.bundle, join(elsewhere, 'Faro.app'))
    const r = await verify()
    assert.equal(r.ok, false)
    assert.ok(r.mismatches.includes('server/dist/main.js'))
    assert.equal(await appLeft(copy.place, r), true)
    // And in its new place it is the same app.
    assert.deepEqual(await verifyManifest(join(elsewhere, 'Faro.app/Contents/Resources'), copy.list), { ok: true, mismatches: [] })
  })

  test('put in the Trash and emptied: gone too', async () => {
    rmSync(copy.bundle, { recursive: true })
    assert.equal(await appLeft(copy.place, await verify()), true)
  })

  test('emptied part way: the executable gone and the rest only missing', async () => {
    rmSync(join(copy.bundle, 'Contents/MacOS'), { recursive: true })
    rmSync(join(copy.place.resources, 'ui'), { recursive: true })
    rmSync(join(copy.place.resources, 'server/node_modules'), { recursive: true })
    const r = await verify()
    assert.deepEqual(r.mismatches, ['server/node_modules/pkg/big.bin', 'server/node_modules/pkg/index.js', 'ui/assets/app.js', 'ui/index.html'])
    assert.equal(await appLeft(copy.place, r), true)
  })

  test('the executable gone but a file added or rewritten there: a change, refused as before', async () => {
    rmSync(copy.place.exec)
    mkdirSync(join(copy.place.resources, 'server/plugins/x'), { recursive: true })
    writeFileSync(join(copy.place.resources, 'server/plugins/x/t.mjs'), 'evil()')
    assert.equal(await appLeft(copy.place, await verify()), false)
    rmSync(join(copy.place.resources, 'server/plugins'), { recursive: true })
    writeFileSync(join(copy.place.resources, 'server/dist/main.js'), 'evil()')
    assert.equal(await appLeft(copy.place, await verify()), false)
  })

  test('files missing while the app is still where it was: a change', async () => {
    unlinkSync(join(copy.place.resources, 'ui/index.html'))
    rmSync(join(copy.place.resources, 'native'), { recursive: true })
    assert.equal(await appLeft(copy.place, await verify()), false)
  })

  describe('while Faro runs', () => {
    let refused: IntegrityResult[]
    let seen: IntegrityResult[]
    let watch: FilesWatch | undefined
    const whenGone = { test: (r: IntegrityResult) => appLeft(copy.place, r), seen: (r: IntegrityResult) => void seen.push(r) }
    beforeEach(() => {
      refused = []
      seen = []
    })
    afterEach(() => watch?.close())

    test('moved away: nothing refused (a working server is not stopped), nothing loads from there again, said once', async () => {
      watch = new FilesWatch(verify, (r) => void refused.push(r), 0, whenGone)
      assert.equal(await watch.checkNow(), true)
      renameSync(copy.bundle, join(elsewhere, 'Faro.app'))
      // What main.ts asks before a server that stopped starts again: no, and the app is gone (appMoved), not changed.
      assert.equal(await watch.checkNow(), false)
      assert.equal(watch.gone, true)
      assert.deepEqual(refused, [])
      assert.equal(seen.length, 1)
      assert.equal(watch.idle, false)
      assert.equal(await watch.settled(), false)
      assert.equal(await watch.checkNow(), false)
      assert.equal(seen.length, 1, 'told once, not at every check')
      // Back where it was, as it was built: everything goes on as before.
      renameSync(join(elsewhere, 'Faro.app'), copy.bundle)
      assert.equal(await watch.checkNow(), true)
      assert.equal(watch.gone, false)
      assert.equal(watch.idle, true)
      assert.deepEqual(refused, [])
    })

    test('what was to load again once it moved (a page that died, a window built again): not loaded, and said why', async () => {
      // main.ts: recoverRenderer follows checkNow's answer, and a window built again loads through afterSettled; with
      // the app gone, both have to reach appMoved (`moved`), or the window just stays blank.
      const calls: string[] = []
      const load = () => void calls.push('load')
      const moved = () => void calls.push('moved')
      watch = new FilesWatch(verify, (r) => void refused.push(r), 0, whenGone)
      assert.equal(await watch.checkNow(), true)
      watch.afterSettled(load, moved)
      assert.deepEqual(calls, ['load'], 'intact and idle: at once')
      renameSync(copy.bundle, join(elsewhere, 'Faro.app'))
      // A page that died: its files checked during the wait, then the answer followed.
      watch.follow(await watch.checkNow(), load, moved)
      assert.deepEqual(calls, ['load', 'moved'])
      // A window built again after its page kept dying: it waits for the files, and they are not there.
      watch.afterSettled(load, moved)
      await watch.settled()
      await new Promise((r) => setImmediate(r))
      assert.deepEqual(calls, ['load', 'moved', 'moved'])
      assert.deepEqual(refused, [])
      // Back where it was: loads again.
      renameSync(join(elsewhere, 'Faro.app'), copy.bundle)
      watch.follow(await watch.checkNow(), load, moved)
      assert.deepEqual(calls, ['load', 'moved', 'moved', 'load'])
    })

    test('after a refusal, neither: refusing already said so, and Faro is closing', async () => {
      const calls: string[] = []
      watch = new FilesWatch(verify, (r) => void refused.push(r), 0, whenGone)
      writeFileSync(join(copy.place.resources, 'server/dist/main.js'), 'evil()')
      const ok = await watch.checkNow()
      assert.equal(refused.length, 1)
      watch.follow(ok, () => void calls.push('load'), () => void calls.push('moved'))
      watch.afterSettled(() => void calls.push('load'), () => void calls.push('moved'))
      await watch.settled()
      await new Promise((r) => setImmediate(r))
      assert.deepEqual(calls, [])
    })

    test('moved away and something else put in its place: checked like any change, and refused', async () => {
      watch = new FilesWatch(verify, (r) => void refused.push(r), 0, whenGone)
      assert.equal(await watch.checkNow(), true)
      renameSync(copy.bundle, join(elsewhere, 'Faro.app'))
      assert.equal(await watch.checkNow(), false)
      assert.equal(watch.gone, true)
      cpSync(join(elsewhere, 'Faro.app'), copy.bundle, { recursive: true, verbatimSymlinks: true })
      writeFileSync(join(copy.place.resources, 'server/dist/main.js'), 'evil()')
      assert.equal(await watch.checkNow(), false)
      assert.equal(watch.gone, false)
      assert.deepEqual(refused, [{ ok: false, mismatches: ['server/dist/main.js'] }])
    })

    test('moved while it opened: the check at start finds it gone, and refuses nothing', async () => {
      // FSEvents says nothing when the folder watched is moved or deleted as a whole (measured): what notices is the
      // check before a load, here the one at start (main.ts then says so: appMoved).
      renameSync(copy.bundle, join(elsewhere, 'Faro.app'))
      watch = new FilesWatch(verify, (r) => void refused.push(r), 0, whenGone)
      watch.start(copy.place.resources)
      assert.equal(watch.idle, false)
      assert.equal(await watch.settled(), false)
      assert.equal(watch.gone, true)
      assert.equal(seen.length, 1)
      assert.deepEqual(refused, [])
    })

    test('emptied from the Trash while watched: still nothing is refused', async () => {
      let checks = 0
      watch = new FilesWatch(() => (checks++, verify()), (r) => void refused.push(r), 20, whenGone)
      watch.start(copy.place.resources)
      assert.equal(await watch.settled(), true)
      // Until FSEvents reports changes (Finder's file is ignored by the check).
      const before = checks
      await until(() => {
        writeFileSync(join(copy.place.resources, 'ui/.DS_Store'), String(Math.random()))
        return checks > before
      })
      assert.equal(await watch.settled(), true)
      // The executable first, then the files under Resources, one folder at a time (each one reported).
      rmSync(copy.place.exec)
      for (const dir of ['ui', 'server', 'bin', 'native', 'proton-pass']) {
        rmSync(join(copy.place.resources, dir), { recursive: true })
        await new Promise((r) => setTimeout(r, 30))
      }
      await until(() => seen.length)
      assert.equal(await watch.settled(), false)
      assert.equal(await watch.checkNow(), false)
      assert.equal(watch.gone, true)
      assert.deepEqual(refused, [])
    })
  })
})

describe('the whole bundle swapped by renames', () => {
  test('a copy edited aside and renamed into the same place is not the bundle that was recorded, though no event fires under Resources', () => {
    const copy = appCopy()
    try {
      const place = recordPlace(copy.place.resources)
      assert.equal(place.same(), true)
      const aside = join(copy.folder, 'Faro-copy.app')
      cpSync(copy.bundle, aside, { recursive: true, verbatimSymlinks: true })
      writeFileSync(join(aside, 'Contents/Resources/bin/macctl'), 'swapped')
      renameSync(copy.bundle, join(copy.folder, '.old.app'))
      renameSync(aside, copy.bundle)
      assert.equal(place.same(), false)
      assert.equal(recordPlace(copy.place.resources).same(), true, 'recorded again, it is the new one')
    } finally {
      rmSync(copy.folder, { recursive: true, force: true })
    }
  })

  test('what main hands the server (record) is what the server compares, and it agrees with main\'s own check after a swap', () => {
    const copy = appCopy()
    try {
      const place = recordPlace(copy.place.resources)
      const record = place.record()!
      assert.equal(record.resources, copy.place.resources)
      assert.equal(record.identity.length, 3)
      assert.equal(samePlace(record.identity, record.resources), true)
      const aside = join(copy.folder, 'Faro-copy.app')
      cpSync(copy.bundle, aside, { recursive: true, verbatimSymlinks: true })
      renameSync(copy.bundle, join(copy.folder, '.old.app'))
      renameSync(aside, copy.bundle)
      assert.equal(place.same(), false)
      assert.equal(samePlace(record.identity, record.resources), false)
    } finally {
      rmSync(copy.folder, { recursive: true, force: true })
    }
  })

  test('main gives the server the record and runs its refusal when the server says the folders were swapped', () => {
    const read = (p: string) => readFileSync(join(import.meta.dirname, '..', 'src', p), 'utf8')
    assert.match(read('server.ts'), /\.\.\.\(this\.place \? \{ FARO_APP_PLACE: JSON\.stringify\(this\.place\) \} : \{\}\)/)
    assert.match(read('server.ts'), /m\?\.type === 'place:changed'\) return void \(this\.child === child && this\.placeChanged\?\.\(\)\)/)
    assert.match(read('main.ts'), /server\.watchPlace\(place\.record\(\), \(\) => files\.changedNow\(\)\)\n\s+server\.checkBeforeRestart/)
  })

  test('Contents swapped alone, or the app gone from its place, is not the same; a rewrite in place is left to the manifest check', () => {
    const copy = appCopy()
    try {
      const place = recordPlace(copy.place.resources)
      writeFileSync(join(copy.place.resources, 'bin/macctl'), 'edited in place')
      assert.equal(place.same(), true)
      const contents = join(copy.bundle, 'Contents')
      cpSync(contents, join(copy.folder, 'Contents-copy'), { recursive: true })
      renameSync(contents, join(copy.folder, 'Contents-old'))
      renameSync(join(copy.folder, 'Contents-copy'), contents)
      assert.equal(place.same(), false)
      const gone = recordPlace(copy.place.resources)
      rmSync(copy.bundle, { recursive: true, force: true })
      assert.equal(gone.same(), false)
    } finally {
      rmSync(copy.folder, { recursive: true, force: true })
    }
  })

  test('a watch whose check includes the folders refuses the swap, which the files check alone passes', async () => {
    const copy = appCopy()
    try {
      const place = recordPlace(copy.place.resources)
      const refused: IntegrityResult[] = []
      const check = async (): Promise<IntegrityResult> => {
        const r = await verifyManifest(copy.place.resources, copy.list)
        return r.ok && !place.same() ? { ok: false, mismatches: ['Faro.app'] } : r
      }
      const aside = join(copy.folder, 'Faro-copy.app')
      cpSync(copy.bundle, aside, { recursive: true, verbatimSymlinks: true })
      renameSync(copy.bundle, join(copy.folder, '.old.app'))
      renameSync(aside, copy.bundle)
      assert.equal((await verifyManifest(copy.place.resources, copy.list)).ok, true)
      const watch = new FilesWatch(check, (r) => refused.push(r), 5)
      assert.equal(await watch.checkNow(), false)
      assert.deepEqual(refused.map((r) => r.mismatches), [['Faro.app']])
      watch.close()
    } finally {
      rmSync(copy.folder, { recursive: true, force: true })
    }
  })
})
