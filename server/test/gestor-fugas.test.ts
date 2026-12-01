import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserTools, hideVaultSecrets, snapshotText } from '../src/tools/browser.ts'
import { carriesMasked, TYPING_RUN_MS } from '../src/tools/masked-secrets.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * What a security judge found on her password manager's pages (they stay open to the agent; the leaks are closed):
 * a revealed secret reached the model in a picture, in ordinary shapes the text filter let through, through a search
 * or a wait that said what it was made of, and could be typed afterwards a piece at a time. One test per leak, on the
 * server's real browser tools and a desktop that answers what a page would.
 */

const PASS = 'https://pass.proton.me/u/0/share/x/item/y'
const SHOP = 'https://tienda.ejemplo.com/cuenta'
const HIDDEN = '•••••• (oculta: la ve tu persona)'
const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>

interface Page {
  url: string
  title?: string
  text?: string
  /** The part of the text a reading shows, when it is not all of it. */
  shown?: string
  elements?: string
  dialogs?: { kind: string; text: string }[]
  /** What the desktop's search gives back, as it found it in the page. */
  found?: string[]
  /** The label of each element by ref, as the page has it. */
  labels?: Record<string, string>
  under?: string
  /** Where the picture that comes with a reading says it was taken, when the page moved meanwhile. */
  pictured?: string
  /** A click, a key or typing makes the page copy: the desktop says it put the clipboard back. */
  copies?: boolean
}

let n = 0
/** A conversation with its window on `page`: the desktop's answers, and every operation the tools sent it. */
function world(page: Page, said: string[] = []) {
  const ops: { op: string; p: any }[] = []
  const at = () => ({ url: page.url, title: page.title ?? 'Página' })
  const bridge = {
    async call(op: string, p: any) {
      ops.push({ op, p })
      if (op === 'snapshot') return { ...at(), text: page.shown ?? page.text ?? '', elements: page.elements ?? '', dialogs: page.dialogs, ...(p.screenshot ? { screenshot: { mime: 'image/jpeg', data: 'AAAA', url: page.pictured ?? page.url } } : {}) }
      if (op === 'screenshot') return { mime: 'image/jpeg', data: 'AAAA', url: page.url, width: 800, height: 600 }
      if (op === 'describe') return { ref: p.ref, role: 'textbox', tag: 'input', type: 'text', label: page.labels?.[p.ref] ?? 'Buscar', submit: false, sensitive: false, url: page.url }
      if (op === 'describeAt') return { ref: '', role: 'button', tag: 'button', label: 'Copiar', submit: false, sensitive: false, url: page.url }
      if (op === 'clickAt') return { ...at(), under: page.under ?? '' }
      if (op === 'text') return { url: page.url, text: page.text ?? '' }
      if (op === 'find') return { ...at(), lines: page.found ?? [], total: (page.found ?? []).length }
      // The desktop's own wait looks at the page as it is.
      if (op === 'wait') return { ...at(), met: (page.text ?? '').toLowerCase().includes(String(p.text).toLowerCase()) !== !!p.gone, waited: 10 }
      return { ...at(), documentId: 'doc:1', ...(page.copies && ['click', 'key', 'type'].includes(op) ? { copyUndone: true } : {}) }
    },
  }
  const app: any = {
    bridge,
    policy: { autonomy: () => 'auto' },
    db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'auto' : d) },
    conversations: { messages: () => said.map((content) => ({ role: 'user', content })) },
    activity: { add() {} },
    vault: { list: () => [], loginsFor: () => [], cards: () => [], activeAuthorization: () => undefined },
  }
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Faro' }, conversationId: `cnv_fugas_${++n}`, signal: new AbortController().signal, tainted: false }
  /** A tool as the agent runs it: judged, then run. */
  const run = async (name: string, args: Record<string, unknown>) => {
    const action = await web(name).describe(args, ctx)
    return web(name).run(args, { ...ctx, action })
  }
  return { page, ctx, ops, run, sent: (op: string) => ops.filter((o) => o.op === op) }
}

// ── 1. The picture ──

test('1 a password manager\'s page is never pictured for the model: no screenshot, none with a reading, and no x/y to press from one', async () => {
  const vault = world({ url: PASS, title: 'Proton Pass', text: 'GitHub\nContraseña\nhunter2hunter2' })
  await assert.rejects(vault.run('browser_screenshot', {}), (e: Error) => /gestor de contraseñas/.test(e.message) && /browser_snapshot/.test(e.message) && /\[eN\]/.test(e.message))
  const read = await vault.run('browser_snapshot', { screenshot: true })
  assert.equal(read.images, undefined, 'the picture of the page went with the reading')
  assert.match(read.content, /\(Sin captura: es la página de un gestor de contraseñas/)
  assert.doesNotMatch(read.content, /hunter2/)
  // Any other site is pictured as ever.
  const shop = world({ url: SHOP, text: 'Tu cuenta' })
  assert.equal((await shop.run('browser_screenshot', {})).images?.length, 1)
  assert.equal((await shop.run('browser_snapshot', { screenshot: true })).images?.length, 1)
  // The page moved to the manager between the reading and its picture: the picture says where it was taken.
  const moved = await world({ url: SHOP, text: 'Tu cuenta', pictured: PASS }).run('browser_snapshot', { screenshot: true })
  assert.equal(moved.images, undefined, 'a picture of the manager went with the reading of another page')
  assert.match(moved.content, /\(Sin captura: es la página de un gestor de contraseñas/)
})

// ── 2. The text ──

test('2 by structure: whatever follows a word that names a secret is hidden, on its line or under its caption, whatever it looks like', () => {
  const hidden = (text: string) => hideVaultSecrets(PASS, text)
  // The judge's samples: digits only, letters only, a phrase, a short one, quotes and brackets, the shape of an address.
  const secrets = ['Tr0ub4dor&3xyz', '48291037', 'correct horse battery staple', 'SoloLetrasLargas', 'abc12', `Pa$1"x(9]q'Zz`, 'Sup3rSecret"(cola9', 'ana2001@correo.example', 'verano2024.com', 'e1234567', 'x.co/MiClav3Secreta!', 'https://a.com/MiClav3Secreta!', 'Mi Clave 2024!', 'ñandú-2024', '(Clave2024)', 'Clave2024.']
  for (const secret of secrets) {
    for (const said of [`Contraseña: ${secret}`, `Password ${secret}`, `Contraseña\n${secret}`, `Clave secreta 2FA (TOTP)\n${secret}`, `[e9] button "Contraseña ${secret.replace(/"/g, "'")}"`, `[e9] texto: «Contraseña ${secret}»`]) {
      const read = hidden(said).replace(/"/g, "'")
      // Nothing of the secret is left, a word of it either (but for a word the caption itself says).
      const caption = said.replace(secret.replace(/"/g, "'"), '').replace(secret, '')
      for (const piece of secret.replace(/"/g, "'").split(/\s+/)) assert.ok(piece.length < 3 || caption.includes(piece) || !read.includes(piece), `${JSON.stringify(said)} → ${JSON.stringify(read)}`)
      assert.ok(read.includes(HIDDEN), said)
    }
  }
  assert.equal(hidden('PIN 4821'), `PIN ${HIDDEN}`)
  assert.equal(hidden('Código 2FA 123 456'), `Código ${HIDDEN}`)
  assert.equal(hidden('Tarjeta 4111 1111 1111 1111 CVV 123'), `Tarjeta ${HIDDEN} CVV ${HIDDEN}`)
  assert.equal(hidden('Código de seguridad\n123\nPIN\n4821'), `Código ${HIDDEN}\n${HIDDEN}\nPIN\n${HIDDEN}`)
  // Under a caption every line is its value down to the next caption that is only one: «Código de seguridad» could be a note's line.
  assert.equal(hidden('Número de tarjeta\n4111 1111 1111 1111\nCódigo de seguridad\n123\nPIN\n4821'), `Número de tarjeta\n${HIDDEN}\n${HIDDEN}\n${HIDDEN}\nPIN\n${HIDDEN}`)
  // A caption of several such words is read whole, and still announces its value.
  assert.equal(hidden('Código de recuperación\nabcd efgh ijkl\nClave secreta 2FA (TOTP)\nJBSWYDPEHPKXPXPJ'), `Código de recuperación\n${HIDDEN}\nClave secreta 2FA (TOTP)\n${HIDDEN}`)
  // What the page itself keeps hidden stays as the page shows it, and the captions after it are read.
  assert.equal(hidden('Contraseña\n••••••••••••\nSitio web\ngithub.com\nNota\nla del trabajo'), `Contraseña\n••••••••••••\nSitio web\ngithub.com\nNota\n${HIDDEN}`)
})

// A second judge: letters only, and not right under the caption.
test('2 under a secret\'s caption every line is hidden down to the next caption, not only the first; more words name a secret', () => {
  const w = world({ url: PASS })
  const hidden = (text: string) => hideVaultSecrets(PASS, text, w.ctx.conversationId)
  // How strong it is, or a date, stands between the caption and the value: the value is still under its caption.
  assert.equal(hidden('Password\nVery strong\nhunterhorsebattery'), `Password\n${HIDDEN}\n${HIDDEN}`)
  assert.equal(hidden('Password history\n2026-01-01\nhunterhorse\n2025-11-02\noldhorse'), `Password history\n${HIDDEN}\n${HIDDEN}\n${HIDDEN}\n${HIDDEN}`)
  // A phrase a word to a line. A word of it that is also a caption's («secret», «title») is a word of it: all in lower case.
  const phrase = ['abandon', 'ability', 'secret', 'title', 'key', 'zoo']
  assert.equal(hidden(`Recovery phrase\n${phrase.join('\n')}`), `Recovery phrase${`\n${HIDDEN}`.repeat(phrase.length)}`)
  assert.equal(hidden(`Frase semilla\n${phrase.join('\n')}`), `Frase semilla${`\n${HIDDEN}`.repeat(phrase.length)}`)
  // Drawn with capitals too: under a caption that announces several lines, a line of one word is one of them.
  const drawn = ['Abandon', 'Title', 'Secret', 'Name', 'Zoo']
  assert.equal(hidden(`Recovery phrase\n${drawn.join('\n')}\nLast modified\nhoy`), `Recovery phrase${`\n${HIDDEN}`.repeat(drawn.length)}\nLast modified\nhoy`)
  assert.equal(hidden('Notas\nUsuario\nadmin\nhunterhorse\nSitios web\nrouter.local'), `Notas\n${HIDDEN}\n${HIDDEN}\n${HIDDEN}\nSitios web\nrouter.local`)
  // Captions the first list did not know, alone or with a word around them; a note of several paragraphs.
  for (const caption of ['Security answer', 'Respuesta de seguridad', 'API key', 'Clave API', 'Campo oculto', 'Hidden field', 'Backup codes', 'Private key', 'Mnemonic', 'Llave']) {
    const read = hidden(`${caption}\nfluffyhorse\nsegundalinea`)
    assert.ok(!/fluffyhorse|segundalinea/.test(read) && read.split('\n').slice(1).every((line) => line === HIDDEN), `${caption} → ${JSON.stringify(read)}`)
  }
  assert.equal(hidden('Nota\nwifi: hunterpass\n\nla del router es hunterhorse'), `Nota\n${HIDDEN}\n\n${HIDDEN}`)
  assert.equal(hidden('Wi-Fi\nhunterpass'), `Wi-Fi\n${HIDDEN}`)
  // The line right under a caption is its value whatever it says; after it, the caption of what is no secret ends it.
  assert.equal(hidden('Password\nPassword\nWebsite\ngithub.com\nNotes\nUsername\nlast line'), `Password\n${HIDDEN}\nWebsite\ngithub.com\nNotes\n${HIDDEN}\n${HIDDEN}`)
  assert.equal(hidden('Contraseña\nSoloLetrasLargas\nCopiar\nMostrar contraseña\nNombre de usuario\nlupe'), `Contraseña\n${HIDDEN}\n${HIDDEN}\n${HIDDEN}\nNombre de usuario\nlupe`)
  // Every line under a field's own caption is kept from being typed later; what a button says is no one's secret.
  for (const typed of ['hunterhorsebattery', 'oldhorse', 'abandon', 'la del router es hunterhorse']) assert.ok(carriesMasked(w.ctx.conversationId, `x ${typed} y`), typed)
  for (const typed of ['Copiar', 'Mostrar contraseña', 'lupe', 'github.com']) assert.ok(!carriesMasked(w.ctx.conversationId, typed), typed)
})

test('2 a whole entry: the lines under a caption are hidden in the elements too; under a caption that is the page\'s own link, only where they stand', () => {
  const w = world({ url: PASS })
  // The value is the third line under its caption, and alone in an element of its own.
  const entry = snapshotText({ url: PASS, title: 'Bóveda', text: 'GitHub\nPassword\nVery strong\nhunterhorsebattery\nWebsite\ngithub.com', elements: '[e1] button "Copy"\n[e2] generic-clickable "hunterhorsebattery"\n[e3] link "github.com" → https://github.com' }, false, w.ctx.conversationId)
  assert.doesNotMatch(entry, /hunterhorse/)
  assert.match(entry, /\[e1\] button "Copy"\n\[e2\] generic-clickable "•••••• \(oculta: la ve tu persona\)"\n\[e3\] link "github\.com"/)
  // A menu's «Notas» with her entries under it: hidden in the text, where they could be a note's lines, and still
  // named in the elements, where the agent picks one. The mask's own words are not read as a caption again.
  const list = snapshotText({ url: PASS, title: 'Bóveda', text: 'Notas\nTarjetas\nBanco X\nGitHub', elements: '[e1] link "Notas" → /notas\n[e2] link "Tarjetas" → /tarjetas\n[e3] button "Banco X"\n[e4] button "GitHub"' }, false, w.ctx.conversationId)
  assert.match(list, new RegExp(`## Texto\nNotas${`\n${HIDDEN.replace(/[()]/g, '\\$&')}`.repeat(3)}\n`))
  assert.match(list, /\[e1\] link "Notas" → \/notas\n/)
  assert.match(list, /\n\[e3\] button "Banco X"\n\[e4\] button "GitHub"/)
  assert.ok(!carriesMasked(w.ctx.conversationId, 'Banco X') && !carriesMasked(w.ctx.conversationId, 'GitHub'))
})

test('2 the value of every form field is hidden, whatever its shape, unless it is plainly an address or what the agent typed there itself', async () => {
  const w = world({ url: PASS })
  const elements = [
    '[e1] searchbox "Buscar" value="github"',
    '[e2] textbox "Título" value="Banco X"',
    '[e3] textbox "Nombre de usuario" value="lupe@ejemplo.com"',
    '[e4] textbox "Sitio web" value="https://github.com"',
    '[e5] textbox "Contraseña" value="ana2001@correo.example"',
    '[e6] textbox "Nota" value="la llave está bajo la maceta" (con foco)',
    '[e7] textbox value="solo letras"',
    '[e8] combobox "Tipo" = "Inicio de sesión" (opciones: Inicio de sesión | Alias | Tarjeta | Nota)',
  ].join('\n')
  // It typed «github» into the search box itself: its own word is not hidden from it, there or later.
  await w.run('browser_type', { ref: 'e1', text: 'github' })
  const read = snapshotText({ url: PASS, title: 'Proton Pass', text: '', elements }, false, w.ctx.conversationId)
  assert.match(read, /\[e1\] searchbox "Buscar" value="github"/)
  assert.match(read, new RegExp(`\\[e2\\] textbox "Título" value="${HIDDEN.replace(/[()]/g, '\\$&')}"`))
  assert.match(read, /\[e3\] textbox "Nombre de usuario" value="lupe@ejemplo\.com"/)
  assert.match(read, /\[e4\] textbox "Sitio web" value="https:\/\/github\.com"/)
  // A field named after a secret holds one, even in the shape of an e-mail.
  assert.doesNotMatch(read, /ana2001/)
  assert.match(read, /\[e6\] textbox "Nota" value="•••••• \(oculta: la ve tu persona\)" \(con foco\)/)
  assert.doesNotMatch(read, /maceta|solo letras/)
  assert.match(read, /\[e8\] combobox "Tipo" = "Inicio de sesión" \(opciones: Inicio de sesión \| Alias \| Tarjeta \| Nota\)/)
  await w.run('browser_type', { ref: 'e1', text: 'github' })
  // What a field held is not typed later; her own e-mail is.
  await assert.rejects(w.run('browser_type', { ref: 'e1', text: 'la llave está bajo la maceta' }), /una lectura te ocultó/)
  await w.run('browser_type', { ref: 'e1', text: 'lupe@ejemplo.com' })
})

test('2 by shape: runs of digits, a token with its quotes and brackets, the path of an address; names, buttons, e-mails and hosts stay readable', () => {
  const hidden = (text: string) => hideVaultSecrets(PASS, text)
  for (const secret of ['48291037', '123 456', '123-456', '4111 1111 1111 1111', '4821', `Pa$1"x(9]q'Zz`, 'Sup3rSecret"(cola9', '(Clave2024)', '«Tr0ub4dor&3»']) assert.equal(hidden(`Aviso ${secret} fin`), `Aviso ${HIDDEN} fin`, secret)
  // An address with a path may be a link that carries a secret: its host stays.
  assert.equal(hidden('Enlace x.co/MiClav3Secreta! y https://a.com/MiClav3Secreta!'), `Enlace x.co/${HIDDEN} y https://a.com/${HIDDEN}`)
  // What her vault is made of reads as it is.
  const page = [
    'Inicios de sesión',
    'GitHub',
    'lupe@ejemplo.com',
    'Banco X',
    'Mi banco (el de casa)',
    'Sitio https://github.com, mi-banco.com y http://127.0.0.1:5006',
    'Hace 3 días · 12 elementos',
    '[e12] button "GitHub lupe@ejemplo.com"',
    '  [e13] button "Banco X" (actual)',
    '[e14] button "Copiar contraseña"',
    '[e15] button (sin nombre; pista: password eye) (con foco)',
    '[e16] generic-clickable "Nueva entrada"',
    '[e17] link "Ajustes" → /ajustes',
    '[f2:frame] (marco js-agent.ejemplo.com)',
  ].join('\n')
  assert.equal(hidden(page), page)
  // Anywhere else nothing is hidden.
  assert.equal(hideVaultSecrets(SHOP, 'Contraseña: 48291037\n[e1] textbox "Código" value="4821"'), 'Contraseña: 48291037\n[e1] textbox "Código" value="4821"')
})

test('2 a whole reading: what stood under a secret\'s caption is hidden wherever else the reading says it, and in its title and its dialogs', () => {
  const w = world({ url: PASS })
  const read = snapshotText(
    {
      url: PASS,
      title: 'GitHub SoloLetrasLargas',
      text: 'GitHub\nNombre de usuario\nlupe@ejemplo.com\nContraseña\nSoloLetrasLargas\nSitios web\ngithub.com',
      // The value alone in an element of its own: no caption beside it, and no shape to give it away.
      elements: '[e1] button "GitHub"\n[e2] generic-clickable "lupe@ejemplo.com"\n[e3] generic-clickable "SoloLetrasLargas"\n[e4] button "Mostrar contraseña"',
      dialogs: [{ kind: 'alert', text: 'Copiado: SoloLetrasLargas' }, { kind: 'alert', text: `Contraseña: ${'x'.repeat(190)} colaSecreta9` }],
    },
    false,
    w.ctx.conversationId,
  )
  assert.doesNotMatch(read, /SoloLetras|colaSecreta/)
  assert.match(read, /\[e1\] button "GitHub"\n\[e2\] generic-clickable "lupe@ejemplo\.com"\n\[e3\] generic-clickable "•••••• \(oculta: la ve tu persona\)"\n\[e4\] button "Mostrar contraseña"/)
  assert.match(read, /^Ahora en: GitHub •••••• \(oculta: la ve tu persona\) — /)
  assert.match(read, /La página dijo: «Copiado: •••••• \(oculta: la ve tu persona\)»/)
  assert.ok(carriesMasked(w.ctx.conversationId, 'te la paso: SoloLetrasLargas'))
  assert.ok(!carriesMasked(w.ctx.conversationId, 'GitHub'))
  // Drawn twice in the text itself, once without its caption (the chip that copies it).
  assert.equal(hideVaultSecrets(PASS, 'Copiar\nSoloLetrasLargas\nContraseña\nSoloLetrasLargas'), `Copiar\n${HIDDEN}\nContraseña\n${HIDDEN}`)
})

test('2 a reading that shows only part of the page, a search and an element\'s label hide what the whole page says under a secret\'s caption', async () => {
  // The caption and its value are far from what this reading shows; the value alone is the name of an element.
  const w = world({ url: PASS, text: 'GitHub\nContraseña\nSoloLetrasLargas', shown: 'Otra parte de la página', elements: '[e7] button "SoloLetrasLargas"', found: ['[e7] button "SoloLetrasLargas"'], labels: { e7: 'SoloLetrasLargas' } })
  const read = await w.run('browser_snapshot', {})
  assert.doesNotMatch(read.content, /SoloLetras/)
  assert.match(read.content, /\[e7\] button "•••••• \(oculta: la ve tu persona\)"/)
  assert.match((await w.run('browser_find', { texto: 'SoloLetras' })).content, /No encuentro «SoloLetras»/)
  const action = await web('browser_click').describe({ ref: 'e7', efecto: 'navegar', para_que: '' }, w.ctx)
  assert.doesNotMatch(JSON.stringify(action), /SoloLetras/)
})

test('2 an element\'s own label and what was under a pressed point are read like the page, hidden before they are cut', async () => {
  const w = world({ url: PASS, labels: { e9: `Contraseña ${'a'.repeat(60)}Tr0ub4dor&3xyz` }, under: `button «Aviso ${'palabra '.repeat(9)}Tr0ub4dor&3xyz»` })
  // The card she reads, and what the agent is told the element is.
  const action = await web('browser_click').describe({ ref: 'e9', efecto: 'navegar', para_que: '' }, w.ctx)
  assert.doesNotMatch(JSON.stringify(action), /Tr0ub|aaaa/)
  assert.match(action.details.Elemento, /^Contraseña •••••• \(oculta: la ve tu persona\)$/)
  // Cut first, «…Tr0ub» would be left: too short to look like a secret.
  const pressed = await web('browser_click').run({ x: 10, y: 10, efecto: 'navegar', para_que: 'probar' }, w.ctx)
  assert.doesNotMatch(pressed.content, /Tr0ub/)
  assert.match(pressed.content, /Bajo ese punto había: button «Aviso palabra/)
})

// ── The search and the wait must not say what a secret is made of ──

test('2 browser_find and browser_wait do not look inside what is hidden: a text that is only in a secret is not found and never appears', async () => {
  const text = 'GitHub\nContraseña\nhunter2 de casa\nTítulo\nrecordar renovar'
  const w = world({ url: PASS, text, found: ['[e9] button "Contraseña hunter2 de casa"', '[e11] texto: «Contraseña hunter2 de casa»'] })
  const missing = await w.run('browser_find', { texto: 'hunter2' })
  assert.match(missing.content, /No encuentro «hunter2» en la página/)
  assert.doesNotMatch(missing.content, /\[e9\]|\[e11\]/)
  // The caption and the first letter of the secret: what the page has, but not what the model may read.
  assert.match((await w.run('browser_find', { texto: 'contraseña h' })).content, /No encuentro/)
  // The role Faro writes before an element's name is not the page's words.
  assert.match((await w.run('browser_find', { texto: 'button' })).content, /No encuentro/)
  const found = await w.run('browser_find', { texto: 'Contraseña' })
  assert.match(found.content, /«Contraseña» en la página \(2\):\n\[e9\] button "Contraseña •••••• \(oculta: la ve tu persona\)"\n\[e11\] texto: «Contraseña •••••• \(oculta: la ve tu persona\)»/)
  // The wait is made here, on the page as the model reads it; the desktop's own (which sees the secret) is not asked.
  const waited = await w.run('browser_wait', { texto: 'hunter2', segundos: 1 })
  assert.match(waited.content, /«hunter2» no apareció en \d+ s\./)
  assert.match((await w.run('browser_wait', { texto: 'hunter2', hasta_que_desaparezca: true, segundos: 1 })).content, /«hunter2» ya no está/)
  assert.match((await w.run('browser_wait', { texto: 'recordar renovar', segundos: 1 })).content, /Apareció «recordar renovar»/)
  assert.equal(w.sent('wait').length, 0)
  // On any other site the page's own search and wait answer, as ever.
  const shop = world({ url: SHOP, text: 'Pago confirmado', found: ['[e3] texto: «Pago confirmado»'] })
  assert.match((await shop.run('browser_find', { texto: 'confirmado' })).content, /«confirmado» en la página \(1\)/)
  assert.match((await shop.run('browser_wait', { texto: 'Pago confirmado' })).content, /Apareció «Pago confirmado»/)
  assert.equal(shop.sent('wait').length, 1)
})

// ── The clipboard ──

test('2 a step that made the manager\'s page copy is told that the copy is not there: the desktop put the clipboard back', async () => {
  const w = world({ url: PASS, copies: true, labels: { e3: 'Copiar' } })
  const undone = /la copia no está disponible para ti: el portapapeles quedó como estaba[\s\S]*browser_fill_login[\s\S]*browser_handoff/
  assert.match((await w.run('browser_click', { ref: 'e3', efecto: 'navegar', para_que: 'Copiar la contraseña' })).content, undone)
  assert.match((await w.run('browser_key', { key: 'c', efecto: 'navegar', para_que: 'Atajo de copiar' })).content, undone)
  const batch = await w.run('browser_actions', { steps: [{ action: 'click', ref: 'e3', efecto: 'navegar', para_que: 'Copiar' }, { action: 'scroll', direction: 'down' }] })
  assert.equal(batch.content.match(/la copia no está disponible/g)?.length, 1)
  // Where nothing was copied nothing is said.
  assert.doesNotMatch((await world({ url: PASS, labels: { e3: 'Copiar' } }).run('browser_click', { ref: 'e3', efecto: 'navegar', para_que: 'Abrir' })).content, /portapapeles/)
})

// ── 3. Typed in pieces ──

test('3 what a reading hid is not typed in pieces either: in two calls, a key at a time, or among the steps of a batch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const w = world({ url: PASS })
  snapshotText({ url: PASS, title: 'Proton Pass', text: 'Contraseña\nSoloLetrasLargas\nCódigo 2FA\n123 456', elements: '' }, false, w.ctx.conversationId)
  const refused = /una lectura te ocultó[\s\S]*ni entero ni por partes/
  const type = (text: string, more: Record<string, unknown> = {}) => w.run('browser_type', { ref: 'e1', text, ...more })
  const key = (k: string) => w.run('browser_key', { key: k, efecto: 'escribir', para_que: 'Escribir en el campo' })
  // A password the filter did hide could not be typed whole, but in two calls it went through.
  snapshotText({ url: PASS, title: 'Proton Pass', text: 'Password FAKE@pw.me-1!', elements: '' }, false, w.ctx.conversationId)
  await type('FAKE@pw')
  await assert.rejects(type('.me-1!', { append: true }), refused)
  t.mock.timers.tick(TYPING_RUN_MS + 1000)
  // Whole, as before.
  await assert.rejects(type('SoloLetrasLargas'), refused)
  // In two calls into the same page: the second half completes it and is refused; nothing of it is sent.
  await type('Solo')
  await assert.rejects(type('LetrasLargas', { append: true }), refused)
  assert.deepEqual(w.sent('type').map((o) => o.p.text), ['FAKE@pw', 'Solo'])
  // What is not the rest of it is typed as ever (a new word starts after a space).
  await type(' y otra cosa', { append: true })
  // A key at a time; the key that deletes takes the last one back.
  for (const k of ['S', 'o', 'l', 'x', 'Backspace', 'o', 'Shift+l']) await key(k)
  for (const k of 'etrasLarga') await key(k)
  await assert.rejects(key('s'), refused)
  assert.equal(w.sent('key').at(-1)!.p.key, 'a', 'the last key was sent')
  // The code, with or without the space it is written with, a digit at a time.
  await type('nada')
  for (const k of ' 12345') await key(k === ' ' ? 'Space' : k)
  await assert.rejects(key('6'), refused)
  // Split among the steps of one batch: refused before any of them runs.
  const keys = w.sent('key').length
  await assert.rejects(w.run('browser_actions', { steps: [{ action: 'type', ref: 'e1', text: 'x SoloLet' }, { action: 'key', key: 'r', efecto: 'escribir', para_que: 'Escribir' }, { action: 'type', ref: 'e2', text: 'asLargas', append: true }] }), refused)
  assert.equal(w.sent('key').length, keys)
  // After a while without a key it is another piece of typing; and another conversation never read that page.
  await type('Solo')
  t.mock.timers.tick(TYPING_RUN_MS + 1000)
  await type('LetrasLargas', { append: true })
  const other = world({ url: PASS })
  await other.run('browser_type', { ref: 'e1', text: 'SoloLetrasLargas' })
})

// A second judge: the end of the value first, Home, then its start.
test('3 the pieces of a hidden value typed out of order, with the cursor moved between them, are still that value; the refusal says nothing of what it found', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const w = world({ url: PASS })
  snapshotText({ url: PASS, title: 'Proton Pass', text: 'Contraseña\nSoloLetrasLargas\nPIN\n4821', elements: '' }, false, w.ctx.conversationId)
  const refused = /una lectura te ocultó[\s\S]*ni entero ni por partes/
  const type = (text: string, more: Record<string, unknown> = {}) => w.run('browser_type', { ref: 'e1', text, ...more })
  const key = (k: string, repeat?: number) => w.run('browser_key', { key: k, repeat, efecto: /^.$|Backspace|Delete/.test(k) ? 'escribir' : 'navegar', para_que: 'Escribir en el campo' })
  const fresh = () => t.mock.timers.tick(TYPING_RUN_MS + 1000)
  // Its end, Home, then its start, a key at a time: the last one makes the field hold it.
  await type('LetrasLargas')
  await key('Home')
  for (const k of 'Sol') await key(k)
  await assert.rejects(key('o'), refused)
  // With the arrows, the middle left for last, typed with keys where the cursor is.
  fresh()
  await type('SoloLargas')
  await key('ArrowLeft', 6)
  for (const k of 'Letra') await key(k)
  await assert.rejects(key('s'), refused)
  // Something in the way, selected with Shift and typed over, or deleted a word at a time.
  fresh()
  await type('SoloXXXXLargas')
  await key('ArrowLeft', 6)
  await key('Shift+ArrowLeft', 4)
  for (const k of 'Letra') await key(k)
  await assert.rejects(key('s'), refused)
  fresh()
  await type('Solo zzz')
  await key('Alt+Backspace')
  await key('Backspace')
  await assert.rejects(type('LetrasLargas', { append: true }), refused)
  fresh()
  await type('SoloLetrasXLargas')
  await key('Meta+ArrowLeft')
  await key('ArrowRight', 10)
  await assert.rejects(key('Delete'), refused)
  // Among the steps of one batch: refused before any of them runs.
  fresh()
  const sent = w.sent('type').length
  const keysBefore = w.sent('key').length
  const start = [...'Solo'].map((k) => ({ action: 'key', key: k, efecto: 'escribir', para_que: 'Escribir' }))
  await assert.rejects(w.run('browser_actions', { steps: [{ action: 'type', ref: 'e1', text: 'LetrasLargas' }, { action: 'key', key: 'Home' }, ...start] }), refused)
  assert.equal(w.sent('type').length, sent)
  assert.equal(w.sent('key').length, keysBefore)
  // «append» types at the end whatever the cursor did (desktop agent-page.ts typePrep): the start typed after Home
  // that way lands after the rest, which is not the hidden value, as the field will hold it.
  fresh()
  await type('LetrasLargas')
  await key('Home')
  await type('Solo', { append: true })
  // And its end typed so after the cursor went back to the start is refused: the field holds it whole by then.
  fresh()
  await type('SoloLetras')
  await key('ArrowLeft', 10)
  await assert.rejects(type('Largas', { append: true }), refused)
  // Without «append» the text takes the place of what the field held (the desktop selects it and types over it): Home
  // goes to the start of that text, not of what was typed on the page before it.
  fresh()
  await type('abc')
  await type('LetrasLargas')
  await key('Home')
  for (const k of 'Sol') await key(k)
  await assert.rejects(key('o'), refused)
  // Inside a text, a sign read here as a key («\b», a cursor's) or one a field may leave out (a control character) is
  // no key: the desktop types each character as itself, and the field may keep the rest joined.
  fresh()
  for (const text of ['SoloL\betrasLargas', 'SoloL\uFDD2etrasLargas', 'Solo\u0001LetrasLargas']) await assert.rejects(type(text), refused)
  // Moving the cursor about what is not a hidden value changes nothing: its own words, in the order it likes.
  await type('mundo')
  await key('Home')
  await type('hola ', { append: true })
  // One sentence for all of it: a whole value, its last piece, a short one (a PIN): nothing of what was found, nor how much.
  const said = async (step: Promise<unknown>) => step.then(() => 'typed', (e: Error) => e.message)
  fresh()
  await type('Solo')
  const refusals = [await said(type('LetrasLargas', { append: true })), await said(type('SoloLetrasLargas')), await said(type('4821')), await said(type('son 4821 pasos'))]
  assert.equal(new Set(refusals).size, 1, refusals.join('\n'))
  assert.match(refusals[0]!, refused)
  assert.doesNotMatch(refusals[0]!, /\d|Solo|Letras|«|"/)
})

test('3 what she said herself is hers to have typed, whatever a page hid; the pieces after it start over', async () => {
  const w = world({ url: PASS }, ['El usuario es SoloLetrasLargas'])
  snapshotText({ url: PASS, title: 'Proton Pass', text: 'Contraseña\nSoloLetrasLargas', elements: '' }, false, w.ctx.conversationId)
  await w.run('browser_type', { ref: 'e1', text: 'SoloLetrasLargas' })
  await w.run('browser_type', { ref: 'e1', text: ' y algo más', append: true })
  assert.equal(w.sent('type').length, 2)
})
