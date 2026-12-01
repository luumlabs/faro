import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * publicar/scan-tree.sh: the scan the public copy has to pass, run on the tree as it is now (so a fixture shaped like a
 * key, or a name in a test, is red when it is written, not when publicar/build-public.sh builds the copy: on 23 Nov a
 * merge brought 64 findings that nothing had looked at). Run here on a miniature private repository with a stand-in
 * scanner that reports every line holding a marker and lists what it was given (scan-public.py has its own rules and
 * reads this Mac); what is checked is which tree the scanner is handed.
 */

const ROOT = join(import.meta.dirname, '..', '..')
const PUBLICAR = join(ROOT, 'publicar')
const MARK = 'LEAK-MARK'

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

// What scan-public.py does at its simplest: file:line for each marked line, the kind and no value; the list of files it saw.
const STAND_IN = `import os, sys
tree = sys.argv[1]
seen, found = [], []
for base, _, names in os.walk(tree):
    for n in names:
        path = os.path.join(base, n)
        rel = os.path.relpath(path, tree)
        seen.append(rel)
        for i, line in enumerate(open(path, errors='replace'), 1):
            if '${MARK}' in line:
                found.append(f'  {rel}:{i} secret:marked')
open(os.environ['SCAN_SAW'], 'w').write('\\n'.join(sorted(seen)))
if found:
    print(f'scan: FAILED, {len(found)} finding(s):')
    print('\\n'.join(found))
    sys.exit(1)
print('scan: clean')
`

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-escaneo-'))
  const priv = join(dir, 'privado')
  const put = (rel: string, text: string) => {
    mkdirSync(join(priv, rel, '..'), { recursive: true })
    writeFileSync(join(priv, rel), text)
  }
  mkdirSync(priv)
  git(priv, 'init', '-q', '-b', 'main')
  mkdirSync(join(priv, 'publicar'))
  copyFileSync(join(PUBLICAR, 'scan-tree.sh'), join(priv, 'publicar', 'scan-tree.sh'))
  put('publicar/exclude.txt', '# left out of the public copy\npublicar/\ninterno/\ndocs/diseño.md\n')
  put('publicar/scan-public.py', STAND_IN)
  put('publicar/opcional/FUNDING.yml', 'github: example\n')
  put('interno/notas.txt', `private notes ${MARK}\n`)
  put('docs/diseño.md', `a working document ${MARK}\n`)
  put('src/a.txt', 'a\n')
  put('src/gone.txt', 'to be deleted\n')
  put('.gitignore', 'ignorado.txt\n')
  git(priv, 'add', '-A')
  git(priv, 'commit', '-q', '-m', 'privado')
  const scan = (env: Record<string, string> = {}) => {
    const saw = join(dir, 'saw.txt')
    rmSync(saw, { force: true })
    const r = spawnSync('/bin/bash', [join(priv, 'publicar', 'scan-tree.sh')], { cwd: priv, encoding: 'utf8', env: { ...process.env, TMPDIR: dir, SCAN_SAW: saw, ...env } })
    return { status: r.status, out: r.stdout + r.stderr, saw: existsSync(saw) ? readFileSync(saw, 'utf8').split('\n').filter(Boolean) : [] }
  }
  return { dir, priv, put, scan }
}

test('scan-tree.sh hands the scanner the repository without what exclude.txt names, plus FUNDING.yml; a clean tree passes', (t) => {
  if (!existsSync(join(PUBLICAR, 'scan-tree.sh'))) return t.skip('the public copy does not carry publicar/')
  const f = fixture()
  try {
    const before = git(f.priv, 'status', '--porcelain')
    const r = f.scan()
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.saw, ['.github/FUNDING.yml', '.gitignore', 'src/a.txt', 'src/gone.txt'])
    assert.equal(git(f.priv, 'status', '--porcelain'), before, 'the repository is not touched')
    assert.deepEqual(readdirSync(f.dir).filter((n) => n.startsWith('faro-escaneo.')), [], 'the folder it worked in is removed')
    // With Sponsors off, as in build-public.sh, FUNDING.yml is not part of the copy.
    assert.deepEqual(f.scan({ FARO_SPONSORS: '0' }).saw, ['.gitignore', 'src/a.txt', 'src/gone.txt'])
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('scan-tree.sh looks at what is written but not committed yet: a new file, an edit; not an ignored file, nor a deleted one', (t) => {
  if (!existsSync(join(PUBLICAR, 'scan-tree.sh'))) return t.skip('the public copy does not carry publicar/')
  const f = fixture()
  try {
    // A new file (not even added) and an edit of a committed one: red now, not after the commit.
    f.put('src/nuevo.txt', `a fixture ${MARK}\n`)
    const fresh = f.scan()
    assert.equal(fresh.status, 1)
    assert.match(fresh.out, /src\/nuevo\.txt:1 secret:marked/)
    assert.doesNotMatch(fresh.out, new RegExp(`${MARK}`), 'only where and what kind, never the value')
    rmSync(join(f.priv, 'src', 'nuevo.txt'))
    f.put('src/a.txt', `a\nedited ${MARK}\n`)
    const edited = f.scan()
    assert.equal(edited.status, 1)
    assert.match(edited.out, /src\/a\.txt:2 secret:marked/)
    git(f.priv, 'checkout', '-q', 'src/a.txt')
    // What .gitignore leaves out is not part of the repository, so it is not part of the copy.
    f.put('ignorado.txt', `local only ${MARK}\n`)
    assert.equal(f.scan().status, 0)
    // A tracked file deleted in the working tree is gone from the next commit: it is not scanned.
    f.put('src/gone.txt', `committed once ${MARK}\n`)
    git(f.priv, 'add', 'src/gone.txt')
    git(f.priv, 'commit', '-q', '-m', 'con gone')
    assert.equal(f.scan().status, 1, 'committed, it is a finding')
    rmSync(join(f.priv, 'src', 'gone.txt'))
    const deleted = f.scan()
    assert.equal(deleted.status, 0, deleted.out)
    assert.ok(!deleted.saw.includes('src/gone.txt'))
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('scan-tree.sh fails on a committed finding, and on an exclude.txt line that names something that is not there', (t) => {
  if (!existsSync(join(PUBLICAR, 'scan-tree.sh'))) return t.skip('the public copy does not carry publicar/')
  const f = fixture()
  try {
    f.put('src/b.txt', `committed ${MARK}\n`)
    git(f.priv, 'add', '-A')
    git(f.priv, 'commit', '-q', '-m', 'con hallazgo')
    const bad = f.scan()
    assert.equal(bad.status, 1)
    assert.match(bad.out, /src\/b\.txt:1 secret:marked/)
    assert.match(bad.out, /el árbol no pasa el escaneo/)
    rmSync(join(f.priv, 'src', 'b.txt'))
    f.put('publicar/exclude.txt', 'publicar/\ninterno/\nque-no-esta/\n')
    const stale = f.scan()
    assert.equal(stale.status, 1)
    assert.match(stale.out, /exclude\.txt nombra algo que no está en el árbol: que-no-esta\//)
    assert.deepEqual(stale.saw, [], 'the scanner is not run on a tree that is not the copy')
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('scripts/check-all.sh runs the public scan when the repository has the tools for it, and says nothing in the public copy', () => {
  const text = readFileSync(join(ROOT, 'scripts', 'check-all.sh'), 'utf8')
  // The tool that makes the copy is not in the copy (exclude.txt names publicar/): there the guard is false and the step
  // does not exist, so a contributor's run has nothing to skip and nothing to be told about.
  assert.match(text, /if \[ -f "\$ROOT\/publicar\/scan-tree\.sh" \]; then/)
  assert.match(text, /run "[^"]*" bash publicar\/scan-tree\.sh/)
  assert.doesNotMatch(text.slice(text.indexOf('publicar/scan-tree.sh')), /skipped\+=\("[^"]*no lleva publicar/)
})

test('scan-public.py catches a short leaked name before an SMS code (only 47 is BCP 47), and catches >= 7-char run hashes in binary ASCII bytes', (t) => {
  if (!existsSync(join(PUBLICAR, 'scan-public.py'))) return t.skip('the public copy does not carry publicar/')
  const py = `
import hashlib, os, subprocess, sys, tempfile

src = ${JSON.stringify(ROOT)}
scanner = open(os.path.join(src, 'publicar', 'scan-public.py'), 'r', encoding='utf-8').read()
short_word = 'zqx'
long_run = 'inventedphone999'
h_short = hashlib.sha256(short_word.encode()).hexdigest()
h_long = hashlib.sha256(long_run.encode()).hexdigest()
patched = scanner.replace('LEAK_RUN_HASHES = {', f'LEAK_RUN_HASHES = {{"{h_short}", "{h_long}", ')

with tempfile.TemporaryDirectory() as tmp:
    sc = os.path.join(tmp, 'scan.py')
    open(sc, 'w', encoding='utf-8').write(patched)

    def run_on(files):
        tree = tempfile.mkdtemp(dir=tmp)
        for name, data in files.items():
            open(os.path.join(tree, name), 'wb').write(data)
        r = subprocess.run([sys.executable, '-I', sc, tree, src], capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr

    # 1) Short name + 47 passes (BCP 47 standard); short name + SMS code fails.
    c1, o1 = run_on({'ok.txt': b'Uses ZQX 47 tags.\\n'})
    assert c1 == 0, o1
    c2, o2 = run_on({'sms.txt': b'ZQX 482913 es tu clave\\n'})
    assert c2 == 1 and 'sms.txt:1 personal:known-leak-hash' in o2, o2

    # 2) In a binary file, a 3-letter run by chance passes, whereas a >= 7-char ASCII metadata run fails.
    c3, o3 = run_on({'clip.bin': b'\\x00\\x01\\x02 ' + short_word.encode() + b' \\x00\\xff'})
    assert c3 == 0, o3
    c4, o4 = run_on({'meta.bin': b'\\x00\\x01\\x02 invented-phone 999 \\x00\\xff'})
    assert c4 == 1 and 'meta.bin:0 personal:known-leak-hash (in binary)' in o4, o4
print('ok')
`
  const r = spawnSync('python3', ['-c', py], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
