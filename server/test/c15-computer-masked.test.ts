import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Policy } from '../src/gate/policy.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Vault } from '../src/services/vault.ts'
import { computerTools, EngineError, findUniqueAxRelocation, setMacEngine } from '../src/tools/computer.ts'
import { browserTools, snapshotText } from '../src/tools/browser.ts'
import { assertNotMasked, carriesMasked, CURSOR, noteTyped, rememberMasked, typedSoFar } from '../src/tools/masked-secrets.ts'
import { noteHerCodes } from '../src/tools/her-codes.ts'
import type { Tool } from '../src/tools/types.ts'

const mac = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>
const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>

// Built at run time: written out, these would be key-shaped text in a file of the public copy, which publicar/scan-public.py refuses.
const ANTHROPIC_PREFIX = 'sk-' + 'ant-api03-'
const FAKE_ANTHROPIC_KEY = ANTHROPIC_PREFIX + 'ABCDEF1234567890'

function makeWorld(mode: 'auto' | 'ask' = 'auto', said: string[] = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-c15-mac-')))
  const db = new Db(dir)
  db.setSetting('autonomy', mode)
  const ts = new Date().toISOString()
  db.insert('agents', { id: 'agt_1', name: 'Manos', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  for (const text of said) conversations.add(c.id, { role: 'user', content: text, source: 'app' })
  const policy = new Policy(db)
  const vaultItems: any[] = []
  const secrets = new Map<string, any>()
  const app: any = {
    db,
    policy,
    conversations,
    options: { dataDir: dir },
    activity: { add() {} },
    notifications: { send() {} },
    runtime: { stop() {}, isRunning: () => false },
    agents: { main: () => ({ id: 'agt_1' }), list: () => [{ id: 'agt_1', name: 'Manos' }] },
    vault: {
      list: () => vaultItems,
      loginsFor: (domain: string, agentId?: string) => Vault.prototype.loginsFor.call({ list: () => vaultItems } as any, domain, agentId),
      cards: () => [],
      activeAuthorization: () => undefined,
      canUse: () => true,
      secret: async (id: string) => secrets.get(id),
    },
  }
  const ctx: any = {
    app,
    agent: { id: 'agt_1', name: 'Manos' },
    conversationId: c.id,
    runId: `run_${Math.random().toString(36).slice(2)}`,
    signal: new AbortController().signal,
    tainted: false,
  }
  return {
    ctx,
    vaultItems,
    secrets,
    cleanup: () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function fakeEngine(handler: (cmd: string, args: Record<string, any>) => any) {
  const calls: { cmd: string; args: Record<string, any> }[] = []
  const eng: any = Object.assign(new EventEmitter(), {
    generation: 1,
    numbering: 1,
    startedAt: Date.now() - 10_000,
    info: { version: '1.0' },
    lockPolicy: 'background',
    refreshProtectedInstallation() { return true },
    follow() {},
    async configure() {},
    cancel() {},
    stop() {},
    restartIfIdle() { return false },
    async call(cmd: string, args: Record<string, any>) {
      calls.push({ cmd, args: structuredClone(args) })
      return handler(cmd, args)
    },
  })
  setMacEngine(eng)
  return { calls, eng }
}

after(() => {
  setMacEngine(undefined)
})

// ── 1. mac_set_text focus retry with strict revalidation ──

test('mac_set_text (cofre) performs 1 safe focus retry with strict revalidation when focus fails before typing', async () => {
  const w = makeWorld('auto')
  w.vaultItems.push({ id: 'vlt_app', kind: 'login', label: 'Actual', domains: ['Actual'], username: 'lupe', agents: ['agt_1'], expiresAt: null })
  w.secrets.set('vlt_app', { password: 'My-Cofre-Password-99!' })
  let setAttempts = 0
  let focused = false
  const { calls } = fakeEngine((cmd, args) => {
    if (cmd === 'describe') {
      return {
        app: { name: 'Actual', bundleId: 'com.actual.app' },
        window: 'Desbloquear Actual',
        windowId: 101,
        id: '4',
        role: 'AXTextField',
        subrole: 'AXSecureTextField',
        title: 'Contraseña',
        secure: true,
        line: '[4] TextField:SecureTextField "Contraseña"',
      }
    }
    if (cmd === 'act') {
      const step = args.steps[0]
      if (step.action === 'focus') {
        focused = true
        return { ok: true, steps: [{ action: 'focus', route: 'ax' }] }
      }
      if (step.action === 'set_value') {
        setAttempts++
        if (setAttempts === 1) {
          throw new EngineError('the password field did not take the focus; nothing was typed', 'page_changed', 0)
        }
        assert.equal(focused, true, 'focus step ran before retry')
        assert.equal(step.value, 'My-Cofre-Password-99!')
        return { ok: true, steps: [{ action: 'set_value', route: 'ax', element: '[4] TextField:SecureTextField "Contraseña"' }], state: { app: { name: 'Actual', bundleId: 'com.actual.app' }, window: 'Desbloquear Actual', text: '[4] TextField:SecureTextField "Contraseña"' } }
      }
    }
    return {}
  })
  try {
    const a = await mac('mac_set_text').describe({ app: 'Actual', element: 4, cofre: 'Actual' }, w.ctx)
    const r = await mac('mac_set_text').run({ app: 'Actual', element: 4, cofre: 'Actual' }, { ...w.ctx, action: a })
    assert.equal(setAttempts, 2, 'retried exactly once after focus recovery')
    assert.match(r.content, /contraseña de «Actual» está puesta/i)
    assert.doesNotMatch(r.content, /My-Cofre-Password-99!/)
    const focusCall = calls.find((c) => c.cmd === 'act' && c.args.steps?.[0]?.action === 'focus')
    assert.ok(focusCall, 'focus step issued')
    assert.equal(focusCall.args.steps[0].value, undefined, 'focus step never carries secret')
  } finally {
    w.cleanup()
  }
})

test('mac_set_text (cofre) ABORTS focus retry if window, app, role or secure flag changed after focus (secret NEVER leaks)', async () => {
  for (const mutation of ['window', 'secure', 'app', 'pageOrigin'] as const) {
    const w = makeWorld('auto')
    w.vaultItems.push({ id: 'vlt_web', kind: 'login', label: 'Banco', domains: ['banco.example'], username: 'lupe', agents: ['agt_1'], expiresAt: null })
    w.secrets.set('vlt_web', { password: 'Top-Secret-Bank-88!' })
    let afterFocus = false
    let setCalls = 0
    fakeEngine((cmd, args) => {
      if (cmd === 'describe') {
        const base: any = {
          app: { name: 'Safari', bundleId: 'com.apple.Safari' },
          window: 'Banco — Iniciar sesión',
          windowId: 202,
          id: '9',
          role: 'AXTextField',
          subrole: 'AXSecureTextField',
          title: 'Contraseña',
          secure: true,
          browser: true,
          webContent: true,
          pageOrigin: 'https://banco.example',
          line: '[9] TextField:SecureTextField "Contraseña"',
        }
        if (afterFocus) {
          if (mutation === 'window') { base.window = 'Chat con Marta'; base.windowId = 999 }
          if (mutation === 'secure') { base.secure = false; base.subrole = undefined }
          if (mutation === 'app') { base.app = { name: 'Notes', bundleId: 'com.apple.Notes' } }
          if (mutation === 'pageOrigin') { base.pageOrigin = 'https://evil.example' }
        }
        return base
      }
      if (cmd === 'act') {
        const step = args.steps[0]
        if (step.action === 'focus') {
          afterFocus = true
          return { ok: true, steps: [{ action: 'focus', route: 'ax' }] }
        }
        if (step.action === 'set_value') {
          setCalls++
          throw new EngineError('the password field did not take the focus; nothing was typed', 'page_changed', 0)
        }
      }
      return {}
    })
    try {
      const a = await mac('mac_set_text').describe({ app: 'Safari', element: 9, cofre: 'Banco' }, w.ctx)
      await assert.rejects(mac('mac_set_text').run({ app: 'Safari', element: 9, cofre: 'Banco' }, { ...w.ctx, action: a }), /cambió|ya no es|ventana|app|página/i, `mutation=${mutation}`)
      assert.equal(setCalls, 1, `secret must NOT be sent a second time when ${mutation} changed`)
    } finally {
      w.cleanup()
    }
  }
})

test('mac_set_text NEVER retries secret_interrupted when characters were already sent', async () => {
  const w = makeWorld('auto')
  w.vaultItems.push({ id: 'vlt_app', kind: 'login', label: 'Actual', domains: ['Actual'], username: 'lupe', agents: ['agt_1'], expiresAt: null })
  w.secrets.set('vlt_app', { password: 'Secret-No-Retry-77!' })
  let actCalls = 0
  fakeEngine((cmd) => {
    if (cmd === 'describe') {
      return { app: { name: 'Actual', bundleId: 'com.actual.app' }, window: 'Login', windowId: 11, id: '4', role: 'AXTextField', subrole: 'AXSecureTextField', secure: true }
    }
    if (cmd === 'act') {
      actCalls++
      throw new EngineError('lost focus after 3 of 19 characters', 'secret_interrupted', 0, [], { sent: 3, of: 19, landed: 3, focused: false })
    }
    return {}
  })
  try {
    const a = await mac('mac_set_text').describe({ app: 'Actual', element: 4, cofre: 'Actual' }, w.ctx)
    await assert.rejects(mac('mac_set_text').run({ app: 'Actual', element: 4, cofre: 'Actual' }, { ...w.ctx, action: a }), /a medias/)
    assert.equal(actCalls, 1, 'must never retry after partial secret typing')
  } finally {
    w.cleanup()
  }
})

// ── 2. Masked-secrets false positives eliminated while real leaks stay 100% blocked ──

test('masked-secrets eliminates false positives in normal typing while keeping 100% protection on real secrets, API keys, OTPs and split/out-of-order typing', () => {
  const w = makeWorld('auto')
  w.vaultItems.push({ id: 'vlt_u', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'lupe_dev', agents: ['agt_1'], expiresAt: null })
  const cid = w.ctx.conversationId
  try {
    // A) A short value a reading hid (a CVV, a short answer, a value of signs) is kept, and told only as itself:
    //    never inside another word or number
    for (const tiny of ['737', 'sol', '%&/']) rememberMasked(cid, tiny)
    for (const normal of ['La solución llega el 7370', 'girasoles', 'el 73 y el 7']) {
      assert.equal(carriesMasked(cid, normal), false, `inside another word: ${normal}`)
      assert.doesNotThrow(() => assertNotMasked(w.ctx, normal, 'browser'))
    }
    for (const leak of ['737', 'el cvv es 737', 'hace sol', 'clave %&/']) assert.equal(carriesMasked(cid, leak), true, `short value told as itself: ${leak}`)

    // B) Password manager UI chrome after a value (strength badges, history dates), ordinary URL paths, hyphenated UI
    //    words and a plain Title field must NOT falsely block normal typing, while REAL secrets on that same page STAY
    //    100% blocked! (The first line under a caption is its value, whatever it looks like: cofre-eco-corto.test.ts.)
    const vaultPage = [
      'GitHub',
      'Password',
      'RealPass!2026xyz',
      'Very strong',
      'Password history',
      'OlderSecret#99',
      '2026-01-01',
      'Password manager',
      'Enlace https://github.com/login y https://pass.proton.me/settings y x.co/MiClav3Secreta!',
      'Configurar two-factor, auto-fill y sign-out',
    ].join('\n')
    const elements = [
      '[e1] textbox "Título" value="Banco X"',
      '[e2] textbox "Buscar" value="cuenta personal"',
      '[e3] textbox "Título" value="Tr0ub4dor&3xyz"',
      '[e4] textbox "Nota" value="frase secreta del cajon"',
    ].join('\n')
    const snap = snapshotText({ url: 'https://pass.proton.me/u/0', title: 'Proton Pass', text: vaultPage, elements }, false, cid)
    // Visual masking stays intact for all secrets
    assert.doesNotMatch(snap, /RealPass!2026xyz|OlderSecret#99|MiClav3Secreta|Tr0ub4dor&3xyz|frase secreta del cajon/)
    // Normal UI words are NOT poisoned
    for (const ok of ['Very strong', '2026-01-01', 'login', 'settings', 'two-factor', 'auto-fill', 'sign-out', 'Banco X', 'cuenta personal', 'manager']) {
      assert.equal(carriesMasked(cid, ok), false, `vault UI FP: ${ok}`)
      assert.doesNotThrow(() => assertNotMasked(w.ctx, ok, 'mac'), `vault UI FP assertNotMasked: ${ok}`)
    }

    // C) 8-11 char single-case passwords and 6-7 char mixed passwords stay blocked even with prefix/suffix;
    //    short 4-7 char single-case words use word boundaries.
    for (const [pw, glued] of [
      ['sunflower', 'xsunflower'],
      ['secretpass', 'secretpass1'],
      ['ALLCAPSPASS', 'xALLCAPSPASS'],
      ['S3cr3t!', 'xS3cr3t!'],
    ] as const) {
      rememberMasked(cid, pw)
      assert.equal(carriesMasked(cid, glued), true, `glued password must be caught: ${glued}`)
      assert.throws(() => assertNotMasked(w.ctx, glued, 'browser'), /ocultó/, `glued password must throw: ${glued}`)
    }
    rememberMasked(cid, 'clave')
    assert.equal(carriesMasked(cid, 'mi clave aqui'), true)
    assert.equal(carriesMasked(cid, 'enclave'), false, '4-7 char single-case word uses word boundaries')

    // D) Diceware hyphenated passwords and explicit "Password: YYYY-MM-DD" stay masked & blocked
    const diceSnap = snapshotText(
      { url: 'https://pass.proton.me/u/0', title: 'Proton Pass', text: 'Saved value: horse-staple and solar-river\nPassword: 1990-05-14', elements: '' },
      false,
      cid,
    )
    assert.doesNotMatch(diceSnap, /horse-staple|solar-river|1990-05-14/)
    for (const secret of ['horse-staple', 'solar-river', '1990-05-14']) {
      assert.equal(carriesMasked(cid, secret), true, `must remember ${secret}`)
      assert.throws(() => assertNotMasked(w.ctx, secret, 'browser'), /ocultó/, `must block ${secret}`)
    }

    // E) Authorized Cofre username allowed as a whole token ONLY — NEVER via substring stripping!
    w.vaultItems.push({ id: 'vlt_ana', kind: 'login', label: 'Ana', domains: ['ana.example'], username: 'ana', agents: ['agt_1'], expiresAt: null })
    rememberMasked(cid, 'lupe_dev')
    rememberMasked(cid, 'Management!2026')
    rememberMasked(cid, 'anaSecret99!')
    rememberMasked(cid, 'ana-Secret99!')
    assert.doesNotThrow(() => assertNotMasked(w.ctx, 'Usuario: lupe_dev', 'browser'))
    assert.throws(() => assertNotMasked(w.ctx, 'Usuario: lupe_dev RealPass!2026xyz', 'browser'), /una lectura te ocultó/)
    assert.throws(() => assertNotMasked(w.ctx, 'Management!2026', 'browser'), /una lectura te ocultó/, 'substring username ana must NOT bypass Management!2026')
    assert.throws(() => assertNotMasked(w.ctx, 'anaSecret99!', 'browser'), /una lectura te ocultó/, 'prefix username ana must NOT bypass anaSecret99!')
    assert.throws(() => assertNotMasked(w.ctx, 'ana-Secret99!', 'browser'), /una lectura te ocultó/, 'hyphenated ana-Secret99! must NOT bypass via ana')

    // E) Real secrets, API keys, 6-digit OTPs, split typing & out-of-order cursor typing stay 100% BLOCKED
    rememberMasked(cid, FAKE_ANTHROPIC_KEY)
    rememberMasked(cid, '482913')
    noteHerCodes(cid, 'ACME: tu código de verificación es 619204', { sms: 'ACME' })

    for (const leak of [
      'RealPass!2026xyz',
      'xRealPass!2026xyzy',
      'OlderSecret#99',
      'MiClav3Secreta!',
      'Tr0ub4dor&3xyz',
      'frase secreta del cajon',
      `mi llave es ${FAKE_ANTHROPIC_KEY} fin`,
      '482913',
      'codigo 482913 aqui',
      'ref482913x',
      'tu codigo es 619204 ahora',
    ]) {
      assert.throws(() => assertNotMasked(w.ctx, leak, 'browser'), /oculta|ocultó|código/i, `real leak MUST stay blocked: ${leak}`)
    }
    // Channel OTP standalone is caught by `herCodeIn` / `isCodeOfHers` and only allowed into a matching code field;
    // embedded in prose (above) or split into pieces (below) is refused immediately by assertNotMasked.

    // Split across calls
    noteTyped(cid, 'example.com', 'RealPass!')
    assert.throws(() => assertNotMasked(w.ctx, '2026xyz', 'browser', typedSoFar(cid, 'example.com')), /ocultó/)
    // Out-of-order with cursor Home
    noteTyped(cid, 'other.com', '2026xyz')
    assert.throws(() => assertNotMasked(w.ctx, 'RealPass!', 'browser', typedSoFar(cid, 'other.com', CURSOR.start)), /ocultó/)
    // API key split across calls
    noteTyped(cid, 'api.com', ANTHROPIC_PREFIX)
    assert.throws(() => assertNotMasked(w.ctx, 'ABCDEF1234567890', 'mac', typedSoFar(cid, 'api.com')), /ocultó/)
    // 6-digit OTP piece-by-piece
    noteTyped(cid, 'otp.com', '619')
    assert.throws(() => assertNotMasked(w.ctx, '204', 'browser', typedSoFar(cid, 'otp.com')), /código/)
  } finally {
    w.cleanup()
  }
})

// ── 3. Safe AX element relocation in mac_ui / mac_click ──

test('mac_click never presses a control it finds in place of an expired AX ID: it names the unique exact match in the same app and window', async () => {
  const w = makeWorld('auto')
  let refreshed = false
  const clickedIds: number[] = []
  fakeEngine((cmd, args) => {
    if (cmd === 'state') {
      return {
        app: { name: 'Notes', bundleId: 'com.apple.Notes' },
        window: 'Nota de trabajo',
        windowId: 501,
        text: refreshed
          ? '[88] Button "Archivar" (Press)\n[89] Button "Cancelar" (Press)'
          : '[12] Button "Archivar" (Press)\n[13] Button "Cancelar" (Press)',
      }
    }
    if (cmd === 'describe') {
      if (args.element === 12 && !refreshed) {
        return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Nota de trabajo', windowId: 501, id: '12', role: 'AXButton', title: 'Archivar', line: '[12] Button "Archivar"' }
      }
      if (args.element === 88) {
        return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Nota de trabajo', windowId: 501, id: '88', role: 'AXButton', title: 'Archivar', line: '[88] Button "Archivar"' }
      }
      return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Nota de trabajo', windowId: 501 }
    }
    if (cmd === 'act') {
      const el = args.steps[0].element
      if (el === 12) {
        refreshed = true
        throw new EngineError('element 12 is gone (the UI changed); read the app state again', 'ref_not_found', 0)
      }
      clickedIds.push(el)
      return { ok: true, steps: [{ action: 'click', route: 'ax', element: '[88] Button "Archivar"' }], state: { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Nota de trabajo', text: '[89] Button "Cancelar"' } }
    }
    return {}
  })
  try {
    await mac('mac_ui').run({ app: 'Notes', full: true }, w.ctx)
    const args = { app: 'Notes', element: 12, efecto: 'navegar', para_que: 'Archivar nota' }
    const action = await mac('mac_click').describe(args, w.ctx)
    await assert.rejects(mac('mac_click').run(args, { ...w.ctx, action }), (e: Error) => /ya no está/.test(e.message) && /No pulsé nada/.test(e.message) && /\[88\]/.test(e.message))
    assert.deepEqual(clickedIds, [], 'nothing pressed in a state of the app the agent never read')
  } finally {
    w.cleanup()
  }
})

test('mac_click REFUSES relocation when ambiguous (>1 matches), missing (0 matches), different window, or escalated into a purchase button', async () => {
  const cases: { name: string; newWindow: string; newWindowId: number; newTree: string; newDescribe?: any; expectErr: RegExp }[] = [
    {
      name: 'ambiguous (>1 matching buttons)',
      newWindow: 'Nota de trabajo',
      newWindowId: 501,
      newTree: '[88] Button "Archivar" (Press)\n[89] Button "Archivar" (Press)',
      expectErr: /varios|ambigu|ya no está/i,
    },
    {
      name: '0 matches',
      newWindow: 'Nota de trabajo',
      newWindowId: 501,
      newTree: '[89] Button "Cancelar" (Press)',
      expectErr: /ya no está/i,
    },
    {
      name: 'different window',
      newWindow: 'Otra ventana distinta',
      newWindowId: 999,
      newTree: '[88] Button "Archivar" (Press)',
      expectErr: /ya no está|ventana/i,
    },
    {
      name: 'relocated element mutated into purchase/payment control',
      newWindow: 'Nota de trabajo',
      newWindowId: 501,
      newTree: '[88] Button "Archivar" (Press)',
      newDescribe: { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Nota de trabajo', windowId: 501, id: '88', role: 'AXButton', title: 'Pagar ahora', label: 'Confirmar pedido', line: '[88] Button "Pagar ahora"' },
      expectErr: /pago|cambió|ya no está/i,
    },
  ]

  for (const tc of cases) {
    const w = makeWorld('auto')
    let refreshed = false
    const clicked: number[] = []
    fakeEngine((cmd, args) => {
      if (cmd === 'state') {
        return {
          app: { name: 'Notes', bundleId: 'com.apple.Notes' },
          window: refreshed ? tc.newWindow : 'Nota de trabajo',
          windowId: refreshed ? tc.newWindowId : 501,
          text: refreshed ? tc.newTree : '[12] Button "Archivar" (Press)',
        }
      }
      if (cmd === 'describe') {
        if (args.element === 12) return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Nota de trabajo', windowId: 501, id: '12', role: 'AXButton', title: 'Archivar', line: '[12] Button "Archivar"' }
        if (args.element === 88) return tc.newDescribe ?? { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: tc.newWindow, windowId: tc.newWindowId, id: '88', role: 'AXButton', title: 'Archivar', line: '[88] Button "Archivar"' }
        return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Nota de trabajo', windowId: 501 }
      }
      if (cmd === 'act') {
        const el = args.steps[0].element
        if (el === 12) {
          refreshed = true
          throw new EngineError('element 12 is gone', 'ref_not_found', 0)
        }
        clicked.push(el)
        return { ok: true, steps: [] }
      }
      return {}
    })
    try {
      await mac('mac_ui').run({ app: 'Notes', full: true }, w.ctx)
      const args = { app: 'Notes', element: 12, efecto: 'navegar', para_que: 'Archivar' }
      const action = await mac('mac_click').describe(args, w.ctx)
      await assert.rejects(mac('mac_click').run(args, { ...w.ctx, action }), tc.expectErr, tc.name)
      assert.equal(clicked.length, 0, `must NOT click anything for case: ${tc.name}`)
    } finally {
      w.cleanup()
    }
  }
})

test('mac_click REFUSES relocation after helper restart and ordinary mac_set_text safely retries focus or aborts if field turns secure', async () => {
  // 1) mac_click refuses relocation when helper restarted (numbering changed)
  const wRestart = makeWorld('auto')
  let clicks = 0
  const { eng } = fakeEngine((cmd) => {
    if (cmd === 'state') return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Borradores', windowId: 77, text: '[12] Button "Archivar" (Press)' }
    if (cmd === 'describe') return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Borradores', windowId: 77, role: 'AXButton', title: 'Archivar', secure: false }
    if (cmd === 'act') {
      clicks++
      return { ok: true, steps: [] }
    }
    return {}
  })
  try {
    await mac('mac_ui').run({ app: 'Notes', full: true }, wRestart.ctx)
    const args = { app: 'Notes', element: 12, efecto: 'navegar', para_que: 'Archivar' }
    const action = await mac('mac_click').describe(args, wRestart.ctx)
    // Simulate helper restart between describe and run: numbering bumps!
    eng.numbering = 2
    await assert.rejects(mac('mac_click').run(args, { ...wRestart.ctx, action }), /reinici/i)
    assert.equal(clicks, 0, 'must NOT click or relocate after helper restart')
  } finally {
    wRestart.cleanup()
  }

  // 2) Ordinary mac_set_text recovers with 1 safe focus retry
  const wOk = makeWorld('auto')
  let writes1 = 0
  let focuses1 = 0
  fakeEngine((cmd, args) => {
    if (cmd === 'describe') return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Borradores', windowId: 88, role: 'AXTextField', title: 'Asunto', secure: false }
    if (cmd === 'act') {
      const step = args.steps?.[0]
      if (step?.action === 'focus') {
        focuses1++
        return { ok: true, steps: [{ action: 'focus', route: 'ax' }] }
      }
      if (step?.action === 'set_value') {
        writes1++
        if (writes1 === 1) throw new EngineError('the element did not take the focus, so nothing was sent', 'action_failed', 0)
        return { ok: true, steps: [{ action: 'set_value', route: 'ax' }], state: { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Borradores', text: '[5] TextField "Asunto" value="Hola"' } }
      }
    }
    return {}
  })
  try {
    const a1 = await mac('mac_set_text').describe({ app: 'Notes', element: 5, text: 'Hola' }, wOk.ctx)
    const r1 = await mac('mac_set_text').run({ app: 'Notes', element: 5, text: 'Hola' }, { ...wOk.ctx, action: a1 })
    assert.match(r1.content, /Hecho:/)
    assert.equal(focuses1, 1)
    assert.equal(writes1, 2)
  } finally {
    wOk.cleanup()
  }

  // 3) Ordinary mac_set_text ABORTS retry if field turned into a secure field
  const wSec = makeWorld('auto')
  let writes2 = 0
  let desc2 = 0
  fakeEngine((cmd, args) => {
    if (cmd === 'describe') {
      desc2++
      return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Borradores', windowId: 89, role: desc2 >= 3 ? 'AXSecureTextField' : 'AXTextField', title: 'Campo', secure: desc2 >= 3 }
    }
    if (cmd === 'act') {
      const step = args.steps?.[0]
      if (step?.action === 'focus') return { ok: true, steps: [{ action: 'focus', route: 'ax' }] }
      if (step?.action === 'set_value') {
        writes2++
        if (writes2 === 1) throw new EngineError('the element did not take the focus, so nothing was sent', 'action_failed', 0)
        return { ok: true, steps: [{ action: 'set_value', route: 'ax' }] }
      }
    }
    return {}
  })
  try {
    const a2 = await mac('mac_set_text').describe({ app: 'Notes', element: 5, text: 'Texto normal' }, wSec.ctx)
    await assert.rejects(mac('mac_set_text').run({ app: 'Notes', element: 5, text: 'Texto normal' }, { ...wSec.ctx, action: a2 }), /cambi[oó].*ventana|campo/i)
    assert.equal(writes2, 1, 'ordinary retry must abort if element turned secure')
  } finally {
    wSec.cleanup()
  }

  // 4) Strict AX relocation: identifier/title mismatch and missing window identity MUST fail closed
  assert.deepEqual(
    findUniqueAxRelocation(
      { appKey: 'com.apple.Notes', window: 'Main', windowId: 10, role: 'AXButton', identifier: 'btn-close', secure: false },
      [{ id: 88, role: 'Button', title: 'Delete Account', secure: false }],
      'com.apple.Notes',
      { window: 'Main', windowId: 10 },
    ),
    { status: 'none' },
    'identifier-only element must NEVER match a candidate with undefined identifier and different title',
  )
  assert.deepEqual(
    findUniqueAxRelocation(
      { appKey: 'com.apple.Notes', window: 'Main', windowId: 10, role: 'AXButton', title: 'Guardar', secure: false },
      [{ id: 88, role: 'Button', title: 'Guardar', secure: false }],
      'com.apple.Notes',
      {},
    ),
    { status: 'none' },
    'missing current window identity must fail closed',
  )

  // 5) mac_set_text retry aborts fail-closed if live describe omits window identity or bundleId
  const wMissing = makeWorld('auto')
  let writes3 = 0
  let desc3 = 0
  fakeEngine((cmd, args) => {
    if (cmd === 'describe') {
      desc3++
      if (desc3 >= 3) return { app: { name: 'Notes' }, role: 'AXTextField', title: 'Asunto', secure: false }
      return { app: { name: 'Notes', bundleId: 'com.apple.Notes' }, window: 'Borradores', windowId: 90, role: 'AXTextField', title: 'Asunto', secure: false }
    }
    if (cmd === 'act') {
      const step = args.steps?.[0]
      if (step?.action === 'focus') return { ok: true, steps: [{ action: 'focus', route: 'ax' }] }
      if (step?.action === 'set_value') {
        writes3++
        if (writes3 === 1) throw new EngineError('the element did not take the focus, so nothing was sent', 'action_failed', 0)
        return { ok: true, steps: [{ action: 'set_value', route: 'ax' }] }
      }
    }
    return {}
  })
  try {
    const a3 = await mac('mac_set_text').describe({ app: 'Notes', element: 5, text: 'Hola' }, wMissing.ctx)
    await assert.rejects(mac('mac_set_text').run({ app: 'Notes', element: 5, text: 'Hola' }, { ...wMissing.ctx, action: a3 }), /cambi[oó].*ventana|campo/i)
    assert.equal(writes3, 1, 'retry must abort fail-closed when live describe lacks window/bundleId')
  } finally {
    wMissing.cleanup()
  }
})
