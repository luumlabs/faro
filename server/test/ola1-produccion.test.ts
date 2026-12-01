import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
process.env.FARO_DISABLE_CLI_SEARCH = '1'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { eraseAll } = await import('../src/gate/privacy.ts')
const { agentFile } = await import('../src/tools/browser.ts')
const { withoutSecretArgs } = await import('../src/tools/secret-args.ts')
const { providerKeyIn } = await import('../../shared/provider-key.ts')
const { setLanguage, language } = await import('../src/i18n/index.ts')

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-ola1-'))
  dirs.push(d)
  return d
}

test('Groq STT in auto mode omits language even if UI language is English, sends temperature=0, and honors explicit es/en', async () => {
  const seen: string[] = []
  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    seen.push(Buffer.concat(chunks).toString('utf8'))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ text: 'Hola mundo en español' }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as any).port
  const prevLang = language().choice
  const app = new App({ dataDir: tmp() })
  try {
    setLanguage('en')
    await app.providers.configure('groq', { apiKey: 'gsk_test_0123456789abcdefghij', baseUrl: `http://127.0.0.1:${port}/openai/v1`, enabled: true })
    app.media.chooseStt('groq')
    assert.equal(app.media.sttLanguage(), 'auto')

    const wav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary')
    const outAuto = await app.media.transcribe(wav, 'audio/wav')
    assert.equal(outAuto, 'Hola mundo en español')
    assert.equal(seen.length, 1)
    assert.ok(!seen[0]!.includes('name="language"'), 'auto mode must omit language so Groq auto-detects per utterance')
    assert.ok(seen[0]!.includes('name="temperature"') && seen[0]!.includes('\r\n\r\n0\r\n'), 'STT should pin temperature=0')

    app.media.chooseSttLanguage('es')
    assert.equal(app.media.sttLanguage(), 'es')
    await app.media.transcribe(wav, 'audio/wav')
    assert.equal(seen.length, 2)
    assert.ok(seen[1]!.includes('name="language"') && seen[1]!.includes('\r\n\r\nes\r\n'), 'explicit es must send language=es')
  } finally {
    setLanguage(prevLang)
    await app.stop()
    srv.close()
  }
})

test('providerKeyIn detects Command Code cmd_ keys', () => {
  const hit = providerKeyIn('mi clave es cmd_test_valid_secret_key_0123456789abcdef')
  assert.equal(hit?.provider, 'commandcode')
  assert.equal(hit?.key, 'cmd_test_valid_secret_key_0123456789abcdef')
})

test('withoutSecretArgs scrubs unsigned text blocks inside meta.gemini_parts', () => {
  const secret = 'SuperSecretPassword987!'
  const cleaned = withoutSecretArgs(
    {
      role: 'assistant',
      content: `Use ${secret} now`,
      toolCalls: [{ id: 'c1', name: 'vault_save', arguments: JSON.stringify({ password: secret }) }],
      meta: {
        gemini_parts: [
          { text: `Use ${secret} now` },
          { text: 'keep', thoughtSignature: 'sig_opaque' },
        ],
      },
    } as any,
    [{ name: 'vault_save', secretArgs: ['password'] }],
  )
  const parts = (cleaned.meta as any).gemini_parts
  assert.ok(!parts[0].text.includes(secret), 'unsigned gemini_parts text must be scrubbed')
  assert.equal(parts[1].text, 'keep', 'signed part remains intact')
})

test('agentFile denies /etc/hosts and allows regular tmp file', () => {
  const dataDir = tmp()
  const etc = agentFile('agt_test', dataDir, '/etc/hosts')
  assert.ok('refused' in etc && etc.refused === 'private')

  const libDir = join(homedir(), 'Library')
  if (existsSync(libDir)) {
    const tmpFile = join(tmp(), 'public.txt')
    writeFileSync(tmpFile, 'ok')
    const ok = agentFile('agt_test', dataDir, tmpFile)
    assert.ok(!('refused' in ok), 'regular tmp file is allowed')
  }
})

test('eraseAll wipes dossier nodes/edges/runs, branch_meta/bridges, and dataDir/sandbox', async () => {
  const dataDir = tmp()
  const app = new App({ dataDir })
  try {
    const node = app.dossier.upsertNode({ domain: 'projects', title: 'Project Atlas', summary: 'Launching project Atlas', layer: 2, origin: 'user_ui' })
    assert.ok(node)
    const agent = app.agents.create({ name: 'Faro', role: 'main', provider: 'deepseek', model: 'deepseek-chat' })
    const conv = app.conversations.create(agent.id, 'chat')
    app.branches.ensureMeta(conv.id, { topicSummary: 'Secret Launch' })
    const sandboxDir = join(dataDir, 'sandbox')
    mkdirSync(sandboxDir, { recursive: true })
    writeFileSync(join(sandboxDir, 'leftover.txt'), 'temp')

    await eraseAll(app)

    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM user_dossier_nodes')?.n, 0)
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM user_dossier_edges')?.n, 0)
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM branch_meta')?.n, 0)
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM branch_bridges')?.n, 0)
    assert.equal(existsSync(join(sandboxDir, 'leftover.txt')), false, 'sandbox files should be removed on eraseAll')
  } finally {
    await app.stop()
  }
})

test('POST /api/faro/messages intercepts Command Code key before branch routing without leaking to conversation title', async () => {
  const dataDir = tmp()
  const app = new App({ dataDir })
  const main = app.agents.create({ name: 'Faro', role: 'main', provider: 'deepseek', model: 'deepseek-chat' })
  app.branches.ensureTrunk(main.id)
  const auth = new Auth(app.db, { admin: 'admin_tok_ola1', strong: 'strong_tok_ola1', bridge: 'bridge_tok_ola1' })
  const server = createServer(createApi(app, auth, { get: () => null, set: () => {} }))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  const headers = { 'content-type': 'application/json', authorization: 'Bearer admin_tok_ola1' }
  try {
    const beforeBranches = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM conversations WHERE kind = 'chat'")?.n ?? 0
    const resKey = await fetch(`http://127.0.0.1:${port}/api/faro/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'cmd_test_secret_key_0123456789abcdef', source: 'mac', requestId: 'req_key_1' }),
    })
    assert.equal(resKey.status, 200)
    const keyBody: any = await resKey.json()
    assert.equal(keyBody.queued, false)
    assert.equal(keyBody.decision?.reason, 'secret-direct')
    const leakedMsg = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE content LIKE '%cmd_test_secret_key%'")?.n ?? 0
    assert.equal(leakedMsg, 0, 'raw provider key must never be stored in messages')
    const afterBranches = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM conversations WHERE kind = 'chat'")?.n ?? 0
    assert.equal(afterBranches, beforeBranches, 'pasting a provider key must not fork a new branch')
    const leaked = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM conversations WHERE title LIKE '%cmd_test_%'")?.n ?? 0
    assert.equal(leaked, 0, 'provider key must never leak into conversation title')
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
    await app.stop()
  }
})
