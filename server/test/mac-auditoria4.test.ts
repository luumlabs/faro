import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { MacEngine, macctlEnv } from '../src/tools/computer.ts'
import { language, setLanguage } from '../src/i18n/index.ts'
import { closedToShell, shellTools } from '../src/tools/mac.ts'
import { launcherIn, protectedPaths, sandboxed, sandboxAvailable } from '../src/tools/seatbelt.ts'

// Explicit audit inventory: do not derive expectations from the production lists at test time.
const HOME = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".netrc",
  ".git-credentials",
  ".docker",
  ".kube",
  ".password-store",
  ".config/gh",
  ".config/gcloud",
  ".config/op",
  "Library/Keychains",
  "Library/Cookies",
  "Library/Mail",
  "Library/Containers/com.apple.mail",
  "Library/Messages",
  "Library/Containers/com.apple.MobileSMS",
  "Library/Safari",
  "Library/Containers/com.apple.Safari",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Google/Chrome Beta",
  "Library/Application Support/Google/Chrome Canary",
  "Library/Application Support/Chromium",
  "Library/Application Support/Firefox",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Application Support/Arc",
  "Library/Application Support/Vivaldi",
  "Library/Application Support/com.operasoftware.Opera",
  "Library/Application Support/Faro",
  "Library/Application Support/faro-desktop",
  "Library/Application Support/Faro-release"
]
const CONNECTORS = [
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".pip/pip.conf",
  ".config/pip",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".gem/credentials",
  ".composer/auth.json",
  ".m2/settings.xml",
  ".vault-token",
  ".terraform.d/credentials.tfrc.json",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zsh_history",
  ".zsh_sessions",
  ".bash_history",
  ".python_history",
  ".node_repl_history",
  ".psql_history",
  ".mysql_history",
  ".claude",
  ".claude.json",
  ".codex",
  ".gemini",
  ".azure",
  ".oci",
  ".config/stripe",
  ".config/rclone",
  ".config/doctl",
  ".config/vercel",
  ".config/netlify",
  ".config/heroku",
  ".config/glab-cli",
  ".config/pypoetry",
  ".config/1Password",
  "Library/Application Support/1Password",
  "Library/Group Containers/2BUA8C4S2C.com.1password",
  "Library/Application Support/Bitwarden",
  "Library/Application Support/Slack",
  "Library/Application Support/discord",
  "Library/Application Support/Signal",
  "Library/Application Support/Notion",
  "Library/Application Support/Telegram Desktop",
  "Library/Application Support/WhatsApp",
  "Library/Group Containers/group.net.whatsapp.WhatsApp.shared",
  "Library/Containers/net.whatsapp.WhatsApp",
  "Library/Application Support/Claude",
  "Library/Application Support/Code/User/globalStorage"
]
const DENIED = [
  "com.faro.*",
  "com.github.Electron",
  "ai.opencode.*",
  "com.deepseek.*",
  "com.nousresearch.*",
  "com.openai.codex*",
  "com.apple.dt.Xcode",
  "com.microsoft.VSCode*",
  "com.visualstudio.code.oss",
  "com.vscodium*",
  "com.todesktop.*",
  "com.exafunction.windsurf",
  "dev.zed.*",
  "com.jetbrains.*",
  "com.panic.Nova",
  "com.apple.shortcuts*",
  "com.raycast.macos",
  "com.runningwithcrayons.Alfred*",
  "com.stairways.keyboardmaestro.*",
  "org.hammerspoon.Hammerspoon",
  "com.hegenberg.BetterTouchTool",
  "com.docker.docker"
]

test('every configured app deny pattern reaches the helper, with runners open in automatic mode', () => {
  const ask = macctlEnv('ask').MACCTL_DENY!.split(',')
  for (const pattern of DENIED) assert.ok(ask.includes(pattern), pattern)
  assert.deepEqual(macctlEnv('auto').MACCTL_DENY!.split(','), ['com.faro.*', 'com.github.Electron'])
  assert.equal(macctlEnv('auto').MACCTL_ALLOW_RUNNERS, '1')
})

test('quoted scripts, search patterns and messages are not launcher or protected-file commands', () => {
  const shell = shellTools.find((t) => t.name === 'shell_run')!
  const commands = [
    `python3 -c "print(json.load(open('cfg.json')))"`,
    `git commit -m '(automator)'`,
    `echo "(open -a Example)"`,
  ]
  for (const command of commands) {
    assert.equal(launcherIn(command), undefined, command)
    const ctx: any = { agent: { id: 'test' }, app: { db: { setting: (_key: string, fallback: unknown) => fallback } } }
    assert.equal((shell.describe({ command }, ctx) as any).tool, 'shell_run', command)
  }
})

test('mentioning private filenames in arguments does not become a protected file access', () => {
  const shell = shellTools.find((t) => t.name === 'shell_run')!
  const commands = [
    `grep "faro.db" source.txt`,
    `git log -S secrets.enc`,
    `echo 'Library/Keychains'`,
    `echo 'security find-generic-password'`,
    `cat ./faro.db`,
  ]
  for (const command of commands) {
    assert.equal(launcherIn(command), undefined, command)
    for (const mode of ['ask', 'auto'] as const) {
      assert.equal(closedToShell(command, mode), false, command)
      const ctx: any = { agent: { id: 'test' }, app: { db: { setting: (key: string, fallback: unknown) => key === 'autonomy' ? mode : fallback } } }
      assert.equal((shell.describe({ command }, ctx) as any).tool, 'shell_run', command)
    }
  }
  for (const command of [`'/usr/bin/open' -a Example`, 'echo ok && osascript -e x', 'env X=1 /usr/bin/open file']) assert.ok(launcherIn(command), command)
})

test('the resident helper follows Faro language without changing its mode', async () => {
  const saved = language().choice
  const engine = new MacEngine(() => process.execPath, macctlEnv, [resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')])
  try {
    setLanguage('es'); engine.follow('ask')
    const first = await engine.call<any>('env')
    assert.equal(first.lang, 'es')
    const typing = engine.call('act', { steps: [{ action: 'type', text: 'slow' }] })
    setLanguage('en'); engine.follow('ask')
    assert.equal(engine.running, true, 'a language change never interrupts an action in flight')
    await typing
    const second = await engine.call<any>('env')
    assert.equal(second.lang, 'en')
    assert.notEqual(second.pid, first.pid)
    assert.equal(second.runners, false)
    engine.follow('ask')
    assert.equal((await engine.call<any>('env')).pid, second.pid)
  } finally { engine.stop(); setLanguage(saved) }
})

test('the complete private-path inventory stays in the intended sandbox profiles', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'faro-a4-paths-')))
  try {
    const home = join(root, 'home'), data = join(root, 'data')
    mkdirSync(home)
    const agent = protectedPaths(data, home)
    const connector = protectedPaths(data, home, [], true)
    for (const path of HOME) {
      assert.ok(agent.includes(join(home, path)), `agent: ${path}`)
      assert.ok(connector.includes(join(home, path)), `connector: ${path}`)
    }
    for (const path of CONNECTORS) {
      assert.ok(connector.includes(join(home, path)), path)
      assert.ok(!agent.includes(join(home, path)), `agent freedom: ${path}`)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Seatbelt refuses actual private reads while permitting filenames as text', { skip: !sandboxAvailable() }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'faro-a4-box-')))
  try {
    const home = join(root, 'home'), dataDir = join(root, 'data'), workDir = join(root, 'work')
    for (const path of [home, dataDir, workDir]) mkdirSync(path)
    const run = (argv: string[]) => new Promise<{ error: unknown; output: string }>((done) => {
      const spec = sandboxed(argv, { home, dataDir, workDir, network: 'none' })
      execFile(spec.command, spec.args, { cwd: workDir, timeout: 5000 }, (error, stdout, stderr) => done({ error, output: stdout + stderr }))
    })
    for (const path of ['.netrc', '.git-credentials', 'Library/Safari/session', '../data/faro.db']) {
      const file = join(home, path)
      mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, 'synthetic-private-value')
      const result = await run(['/bin/cat', file])
      assert.ok(result.error, path)
      assert.doesNotMatch(result.output, /synthetic-private-value/)
      assert.match(result.output, /not permitted/i)
    }
    const result = await run(['/bin/echo', 'faro.db secrets.enc Library/Keychains'])
    assert.equal(result.error, null)
    assert.match(result.output, /faro.db secrets.enc/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})


test('security informational invocations keep the preflight scope they had before C135', () => {
  for (const mode of ['ask', 'auto'] as const) {
    for (const command of ['security', 'security --help', '/usr/bin/security -h', 'sudo security --help', 'env security --help', '/tmp/security inspect']) {
      assert.equal(closedToShell(command, mode), false, `${mode}: ${command}`)
    }
    for (const command of ['security list-keychains', '/usr/bin/security find-generic-password', 'sudo security list-keychains', 'echo ready; security list-keychains']) {
      assert.equal(closedToShell(command, mode), true, `${mode}: ${command}`)
    }
  }
})
