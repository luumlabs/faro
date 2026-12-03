import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * A Go or libtailscale update reaches the native parts that ship (audit 2, A154): faro-tsnet is rebuilt when the Go
 * that built it is not the toolchain's, and the iPhone's TailscaleKit (built apart, not in git) says what it was built
 * from, so a build of the app is told when it is older than what is pinned.
 */

const script = (path: string) => new URL(`../../${path}`, import.meta.url)

/** A project root with a fake Go (`go version -m <bin>` says the binary's Go; `go env GOVERSION` the toolchain's). */
function root(builtWith: string, toolchain: string) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-go-'))
  mkdirSync(join(dir, '.toolchain/go/bin'), { recursive: true })
  mkdirSync(join(dir, 'native/tsnet/bin'), { recursive: true })
  mkdirSync(join(dir, 'native/ios/Frameworks/TailscaleKit.xcframework'), { recursive: true })
  const go = join(dir, '.toolchain/go/bin/go')
  writeFileSync(go, `#!/bin/bash\nif [ "$1" = version ]; then echo "$3: ${builtWith}"; echo "\\tpath\\tfaro/tsnet"; else echo ${toolchain}; fi\n`)
  chmodSync(go, 0o755)
  writeFileSync(join(dir, 'native/tsnet/bin/faro-tsnet'), '#!/bin/sh\n')
  chmodSync(join(dir, 'native/tsnet/bin/faro-tsnet'), 0o755)
  return dir
}

const sh = (file: string, ...args: string[]) => spawnSync('bash', [file, ...args], { encoding: 'utf8' })

test('faro-tsnet is rebuilt when the Go that built it is not the toolchain’s', () => {
  const same = root('go1.27.3', 'go1.27.3')
  const newer = root('go1.27.3', 'go1.27.4')
  try {
    assert.equal(sh(script('native/tsnet/toolchain-changed.sh').pathname, same).status, 1, 'same Go: nothing to rebuild')
    assert.equal(sh(script('native/tsnet/toolchain-changed.sh').pathname, newer).status, 0, 'a newer Go: rebuild')
    // A binary whose Go cannot be read (its `go version -m` fails): rebuilt, it is not known to be current.
    writeFileSync(join(same, '.toolchain/go/bin/go'), '#!/bin/bash\nif [ "$1" = version ]; then exit 1; else echo go1.27.3; fi\n')
    assert.equal(sh(script('native/tsnet/toolchain-changed.sh').pathname, same).status, 0, 'an unreadable binary: rebuild')
    // Nothing to compare (no binary): build.sh and the sources' dates decide.
    rmSync(join(newer, 'native/tsnet/bin/faro-tsnet'))
    assert.equal(sh(script('native/tsnet/toolchain-changed.sh').pathname, newer).status, 1)
  } finally {
    rmSync(same, { recursive: true, force: true })
    rmSync(newer, { recursive: true, force: true })
  }
})

test('assemble-mac.sh rebuilds faro-tsnet when its build script or its Go changed', () => {
  const assemble = readFileSync(script('desktop/scripts/assemble-mac.sh'), 'utf8')
  const gate = assemble.match(/if stale "\$ROOT\/native\/tsnet\/bin\/faro-tsnet"[^\n]*\n[^\n]*\n/)?.[0] ?? ''
  assert.match(gate, /native\/tsnet\/build\.sh/)
  assert.match(gate, /toolchain-changed\.sh/)
})

test('TailscaleKit: the build of the app is told when it is older than the pinned libtailscale or the Go', () => {
  const dir = root('go1.27.3', 'go1.27.3')
  try {
    const ios = join(dir, 'native/ios')
    cpSync(script('native/ios/build-tailscalekit.sh'), join(ios, 'build-tailscalekit.sh'))
    const pinned = readFileSync(join(ios, 'build-tailscalekit.sh'), 'utf8').match(/LIBTAILSCALE_REF:-([0-9a-f]{40})/)?.[1]
    assert.ok(pinned)
    const check = () => sh(script('native/ios/check-tailscalekit.sh').pathname, ios, dir)
    // Built before the framework said what it was built from.
    assert.equal(check().status, 1)
    assert.match(check().stderr, /does not say what it was built from/)
    const stamp = join(ios, 'Frameworks/TailscaleKit.built')
    writeFileSync(stamp, `libtailscale ${pinned}\ngo go1.27.3\n`)
    assert.equal(check().status, 1, 'old stamp without omission tags must be rebuilt')
    assert.match(check().stderr, /web client/)
    writeFileSync(stamp, `libtailscale ${pinned}\ngo go1.27.3\ntags ios,ts_omit_webclient\n`)
    assert.match(check().stderr, /missing Faro tunnel source/)
    const names = ['faro_nologs.go', 'faro_rebind.go', 'stream-overlay.py']
    const sources = join(ios, 'tailscalekit')
    mkdirSync(sources)
    const sha = (data: string) => createHash('sha256').update(data).digest('hex')
    const entries = names.map((name) => {
      writeFileSync(join(sources, name), name)
      return `${sha(name)}  ${name}\n`
    })
    const tool = join(dir, 'native/tsnet/buildtools')
    mkdirSync(tool)
    writeFileSync(join(tool, 'wireguard-init.go'), 'test build overlay')
    const verify = join(ios, '_verify')
    mkdirSync(verify)
    writeFileSync(join(verify, 'wake_fixture.go'), 'simulator wake fixture')
    entries.push(`${sha('simulator wake fixture')}  wake_fixture.go\n`)
    entries.push(`${sha('test build overlay')}  buildtools/wireguard-init.go\n`)
    for (const name of ['go.mod', 'go.sum']) {
      writeFileSync(join(dir, 'native/tsnet', name), name)
      entries.push(`${sha(name)}  ${name}\n`)
    }
    writeFileSync(stamp, `libtailscale ${pinned}\ngo go1.27.3\ntags ios,ts_omit_webclient\nfaro ${sha(entries.join(''))}\n`)
    assert.equal(check().status, 0, check().stderr)
    const moved = join(dir, 'other checkout')
    cpSync(ios, moved, { recursive: true })
    const checkMoved = () => sh(script('native/ios/check-tailscalekit.sh').pathname, moved, dir)
    assert.equal(checkMoved().status, 0, checkMoved().stderr)
    for (const [file, content] of [
      [join(moved, '_verify/wake_fixture.go'), 'simulator wake fixture'],
      [join(dir, 'native/tsnet/go.mod'), 'go.mod'],
      [join(dir, 'native/tsnet/go.sum'), 'go.sum'],
    ]) {
      writeFileSync(file, 'changed')
      assert.match(checkMoved().stderr, /changed since TailscaleKit/)
      writeFileSync(file, content)
    }
    writeFileSync(join(moved, 'tailscalekit', names[1]!), 'changed')
    assert.match(checkMoved().stderr, /changed since TailscaleKit/)
    writeFileSync(stamp, `libtailscale ${'0'.repeat(40)}\ngo go1.27.3\ntags ios,ts_omit_webclient\n`)
    assert.match(check().stderr, /built from libtailscale 0+, and [0-9a-f]{40} is pinned/)
    writeFileSync(stamp, `libtailscale ${pinned}\ngo go1.26.9\ntags ios,ts_omit_webclient\n`)
    assert.match(check().stderr, /built with go1\.26\.9, and the toolchain is go1\.27\.3/)
    assert.equal(check().status, 1)
    // The scripts that build the app call it; the one that builds the framework writes what it checks.
    assert.match(readFileSync(script('mobile/scripts/build-ios.sh'), 'utf8'), /check-tailscalekit\.sh/)
    assert.match(readFileSync(script('mobile/scripts/build-ios-push.sh'), 'utf8'), /check-tailscalekit\.sh/)
    assert.match(readFileSync(join(ios, 'build-tailscalekit.sh'), 'utf8'), /TailscaleKit\.built/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('both tunnel builds reject unused embedded web assets, even reused archives', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-no-webclient-'))
  const binary = join(dir, 'binary')
  const check = () => sh(script('native/tsnet/check-no-webclient.sh').pathname, binary)
  try {
    assert.equal(check().status, 1, 'missing binary is never a passing check')
    for (const asset of ['build/assets/index-test.js.zst', 'Inter.var', 'WireGuard v1 test fixture identifier']) {
      writeFileSync(binary, `other binary bytes\n${asset}\n`)
      assert.equal(check().status, 1, asset)
    }
    writeFileSync(binary, 'no embedded web UI; tunnel-only fixture\n')
    assert.equal(check().status, 0, check().stderr)
    for (const path of ['native/tsnet/build.sh', 'native/ios/build-tailscalekit.sh']) {
      const source = readFileSync(script(path), 'utf8')
      assert.match(source, /-tags (?:ios,)?ts_omit_webclient/)
      assert.match(source, /check-no-webclient\.sh/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
