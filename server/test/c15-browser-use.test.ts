import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserTools } from '../src/tools/browser.ts'
import type { Tool } from '../src/tools/types.ts'

const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>

function loginWorld(els: Record<string, any>, opts: { url?: string; focus?: string; mode?: 'auto' | 'ask' } = {}) {
  const url = opts.url ?? 'https://app.example.com/login'
  const fills: { ref: string; value: string; secret?: boolean }[] = []
  const keys: string[] = []
  const bridge = {
    async call(op: string, p: any) {
      if (op === 'location') return { url, title: 'Login' }
      if (op === 'describe') return { submit: false, ref: p.ref, url, frameUrl: url, frameOrigin: new URL(url).origin, ...els[p.ref] }
      if (op === 'focused') return opts.focus ? { submit: false, ref: opts.focus, url, frameUrl: url, ...els[opts.focus] } : null
      if (op === 'fill') { fills.push({ ref: p.ref, value: p.value, secret: p.secret }); return { ok: true } }
      if (op === 'key') { keys.push(p.key); return { url, title: 'Logged in' } }
      if (op === 'snapshot') return { url, title: 'Logged in', text: 'Bienvenido', elements: '' }
      if (op === 'text') return { url, text: 'Inicia sesión' }
      return { url, title: 'Login' }
    },
  }
  const items = [
    { id: 'vlt_1', kind: 'login', label: 'App', username: 'ana@example.com', authMethod: 'password', domains: ['app.example.com'], agents: ['agt_1'], expiresAt: null },
  ]
  const ctx: any = {
    app: {
      bridge,
      vault: {
        loginsFor: () => items,
        list: () => items,
        secret: async () => ({ password: 'SUPER-SECRET-PW-99!' }),
        activeAuthorization: () => undefined,
      },
      activity: { add() {} },
      db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? (opts.mode ?? 'auto') : d) },
      conversations: { messages: () => [] },
    },
    agent: { id: 'agt_1', name: 'Faro' },
    conversationId: `cnv_c15_b_${Math.random().toString(36).slice(2)}`,
    signal: new AbortController().signal,
    tainted: false,
  }
  return { ctx, fills, keys }
}

test('browser_fill_login accepts type="text" password inputs with autocomplete current-password/new-password while enforcing origin/frame guards', async () => {
  const w = loginWorld({
    e1: { tag: 'input', type: 'text', role: 'textbox', label: 'Usuario', sensitive: false, autocomplete: 'username' },
    e2: { tag: 'input', type: 'text', role: 'textbox', label: 'Contraseña', sensitive: true, passwordField: true, autocomplete: 'current-password' },
    e3: { tag: 'input', type: 'text', role: 'textbox', label: 'Nueva contraseña', sensitive: true, autocomplete: 'new-password' },
    e4: { tag: 'input', type: 'text', role: 'textbox', label: 'Buscar', sensitive: false, autocomplete: 'off' },
    'f1:e9': { tag: 'input', type: 'text', role: 'textbox', label: 'Contraseña', sensitive: true, passwordField: true, autocomplete: 'current-password', frameUrl: 'https://evil.example/iframe', frameOrigin: 'https://evil.example' },
  })
  const fill = web('browser_fill_login')
  const action = await fill.describe({ username_ref: 'e1', password_ref: 'e2' }, w.ctx)
  const r1 = await fill.run({ username_ref: 'e1', password_ref: 'e2' }, { ...w.ctx, action })
  assert.deepEqual(w.fills, [
    { ref: 'e1', value: 'ana@example.com', secret: false },
    { ref: 'e2', value: 'SUPER-SECRET-PW-99!', secret: undefined },
  ])
  assert.doesNotMatch(r1.content, /SUPER-SECRET-PW-99!/)

  // Also works for autocomplete="new-password" without explicit passwordField flag
  w.fills.length = 0
  await fill.run({ password_ref: 'e3' }, { ...w.ctx, action })
  assert.deepEqual(w.fills, [{ ref: 'e3', value: 'SUPER-SECRET-PW-99!', secret: undefined }])

  // Ordinary type="text" without password autocomplete is STILL rejected as password_ref
  await assert.rejects(fill.run({ password_ref: 'e4' }, { ...w.ctx, action }), /no un campo de contraseña/)

  // A type="text" autocomplete="current-password" field MUST NOT be accepted as username_ref
  await assert.rejects(fill.run({ username_ref: 'e2', password_ref: 'e3' }, { ...w.ctx, action }), /no un campo de usuario/)

  // Cross-origin frame STILL 100% blocked even with autocomplete="current-password"
  w.fills.length = 0
  await assert.rejects(fill.run({ password_ref: 'f1:e9' }, { ...w.ctx, action }), /marco que no es app\.example\.com/)
  assert.equal(w.fills.length, 0)
})

test('browser_key on a password field allows Enter/Tab/Shift+Tab/Escape and blocks typing, copy, cut, paste and select-all', async () => {
  const w = loginWorld(
    { e2: { tag: 'input', type: 'password', role: 'textbox', label: 'Contraseña', sensitive: true, code: false } },
    { focus: 'e2', mode: 'auto' },
  )
  const key = web('browser_key')

  // Allowed navigation & submit keys
  for (const [k, extra] of [
    ['Enter', { efecto: 'entrar', para_que: 'Enviar el inicio de sesión' }],
    ['Tab', {}],
    ['Shift+Tab', {}],
    ['Escape', {}],
  ] as const) {
    const a = await key.describe({ key: k, ...extra }, w.ctx)
    assert.ok(a.tool === 'browser_key', `${k} described`)
    await key.run({ key: k, ...extra }, { ...w.ctx, action: a })
  }
  assert.deepEqual(w.keys, ['Enter', 'Tab', 'Shift+Tab', 'Escape'])

  // Blocked typing & clipboard/exfiltration shortcuts (in BOTH describe and run)
  w.keys.length = 0
  const blocked = [
    { key: 'a', efecto: 'escribir', para_que: 'Escribir' },
    { key: '7', efecto: 'escribir', para_que: 'Escribir' },
    { key: 'Space', efecto: 'escribir', para_que: 'Espacio' },
    { key: 'Cmd+C', efecto: 'navegar', para_que: 'Copiar' },
    { key: 'Control+C', efecto: 'navegar', para_que: 'Copiar' },
    { key: 'Meta+X', efecto: 'navegar', para_que: 'Cortar' },
    { key: 'Ctrl+X', efecto: 'navegar', para_que: 'Cortar' },
    { key: 'Cmd+V', efecto: 'escribir', para_que: 'Pegar' },
    { key: 'Ctrl+V', efecto: 'escribir', para_que: 'Pegar' },
    { key: 'Cmd+A', efecto: 'navegar', para_que: 'Seleccionar' },
    { key: 'Ctrl+A', efecto: 'navegar', para_que: 'Seleccionar' },
    { key: 'Shift+Insert', efecto: 'escribir', para_que: 'Pegar' },
    { key: 'Control+Insert', efecto: 'navegar', para_que: 'Copiar' },
  ]
  for (const args of blocked) {
    await assert.rejects(async () => key.describe(args, w.ctx), /contraseña|copiar|cortar|pegar|secreto/i, `describe blocked: ${args.key}`)
    await assert.rejects(async () => key.run(args, w.ctx), /contraseña|copiar|cortar|pegar|secreto/i, `run blocked: ${args.key}`)
  }
  assert.equal(w.keys.length, 0, 'no blocked key ever reached bridge')
})
