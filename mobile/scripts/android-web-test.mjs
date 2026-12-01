// Operate the real debug WebView over the disposable emulator's private ADB forward.
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { randomUUID, createHash } from 'node:crypto'
import { verifyDeviceSignature } from '../../server/src/gate/approvals.ts'

const [port, operation] = process.argv.slice(2)
const fixture = JSON.parse(readFileSync(0, 'utf8') || '{}')
const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
const page = pages.find(p => p.type === 'page' && new URL(p.url).origin === 'https://faro-mobile.invalid')
if (!page) throw new Error('Faro’s native Android WebView has not opened its private origin.')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await once(ws, 'open')
const waiting = new Map()
let sequence = 0
ws.addEventListener('close', () => {
  for (const { reject } of waiting.values()) reject(new Error('The debug WebView closed during the test.'))
  waiting.clear()
})
ws.addEventListener('message', event => {
  const m = JSON.parse(String(event.data))
  if (waiting.has(m.id)) { waiting.get(m.id).resolve(m); waiting.delete(m.id) }
})
async function evaluate(expression) {
  const id = ++sequence
  const answer = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }))
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  const m = await answer
  if (m.error || m.result?.exceptionDetails) throw new Error('The Android WebView rejected the test operation.')
  return m.result.result.value
}
async function until(expression, description, seconds = 30) {
  const end = performance.now() + seconds * 1000
  while (performance.now() < end) {
    if (await evaluate(expression)) return
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  const detail = operation.startsWith('desktop-')
    ? await evaluate("JSON.stringify({panel: !!document.querySelector('dialog.guest-desk'), status: document.querySelector('.guest-desk p')?.textContent, editor: document.querySelector('.guest-window')?.textContent})")
    : ''
  throw new Error([description, detail].filter(Boolean).join(' '))
}
async function type(selector, value) {
  await evaluate(`(() => { const f = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(f,${JSON.stringify(value)});
    f.dispatchEvent(new Event('input',{bubbles:true})); return true })()`)
}
async function clickDesktop(expression) {
  await until(`(() => {
    const el = (${expression});
    if (!el || el.disabled || !el.getClientRects().length) return false;
    el.click(); return true;
  })()`, 'An Android desktop control was unavailable: ' + expression)
}
function desktopButton(english, spanish) {
  return `[...document.querySelectorAll('dialog.guest-desk button')].find(b => ${JSON.stringify([english, spanish])}.includes(b.textContent.trim()))`
}
async function openChat() {
  await until(`(() => {
    const button = [...document.querySelectorAll('button.place')].find(b => b.offsetWidth > 0 && b.querySelector('.place-label')?.textContent === 'Faro')
    if (!button) return false
    button.click()
    return true
  })()`, 'The Faro chat tab did not appear', 65)
  await until("!!document.querySelector('form.composer textarea:not(:disabled)')", 'Android chat did not open')
}
try {
  if (operation === 'notice-actions') {
    await evaluate(`(async () => {
      const plugin = Capacitor.Plugins.LocalNotifications
      const group = 'faro-qa-notice-actions'
      try {
        for (const [id, title] of [[45101, 'Seat'], [45102, 'Route']]) {
          const actions = [1, 2].map(n => ({ id: 'opt:' + n, title: title + ' ' + n }))
          await plugin.registerActionTypes({types: [{id: group, actions}]})
          await plugin.schedule({notifications: [{id, title, body: 'Faro QA', actionTypeId: group, isExactNotification: false}]})
        }
        await plugin.schedule({notifications: [{id: 45103, title: 'Private', body: 'Faro QA', isExactNotification: false}]})
      } finally {
        await plugin.registerActionTypes({types: [{id: group, actions: []}]})
      }
    })()`)
  } else if (operation === 'scheduled-reminder') {
    await until(`(async () => {
      const { notifications } = await Capacitor.Plugins.LocalNotifications.getPending()
      const ours = notifications.filter(n => n.title.startsWith(${JSON.stringify(fixture.titlePrefix)}))
      return ${fixture.removed} ? ours.length === 0 : ours.length === 1 &&
        ours[0].title === ${JSON.stringify(fixture.label)} && ours[0].extra?.faro?.at === ${JSON.stringify(fixture.at)}
    })()`, 'Android did not reconcile the scheduled reminder', 20)
  } else if (operation === 'clear-notice-actions') {
    await evaluate('Capacitor.Plugins.LocalNotifications.removeDeliveredNotificationsById({ids: [45101,45102,45103]})')
  } else if (operation === 'pair') {
    await until("!!document.querySelector('.wl-setup')", 'Pairing screen did not open')
    const existing = await evaluate("Capacitor.Plugins.FaroSecure.getItem({key:'pairedDevice.v1'}).then(v=>!!v.value)")
    if (existing) throw new Error('Use an unpaired debug installation on a disposable emulator.')
    await evaluate("Capacitor.Plugins.FaroTailscale.logout().then(()=>true)")
    const state = await evaluate(`Capacitor.Plugins.FaroTailscale.start({controlURL:${JSON.stringify('http://127.0.0.1:' + fixture.control)}}).then(v=>v.state).catch(e=>'error: '+e.message)`)
    if (state !== 'running') throw new Error('Debug node did not join the local coordinator: ' + state)
    await evaluate("document.querySelector('.wl-buttons button:not(.primary)').click()")
    await until("!!document.querySelector('.wl-code')",'Code field did not open')
    await type('.wl-code',fixture.code)
    await evaluate("document.querySelector('form .wl-go[type=submit],form.wl-form button[type=submit]').click()")
    await until("!!document.querySelector('button.place')", 'Android could not complete pairing with the base',65)
    await openChat()
    await type('form.composer textarea', fixture.message)
    await evaluate(`Capacitor.Plugins.FaroTailscale.addListener('foreground', e => {
      if (e.awayMs >= 60000) window.faroTestReturnedAt = e.returnedAt
    }).then(() => true)`)
    console.log('Android paired and prepared a draft.')
  } else if (operation === 'prepare-upgrade') {
    await type('form.composer textarea', fixture.message)
    await until(`Object.keys(localStorage).some(k => k.startsWith('faro.draft.') && localStorage.getItem(k).includes(${JSON.stringify(fixture.message)}))`, 'The draft was not persisted before the package update')
  } else if (operation === 'upgraded') {
    await until("window.Capacitor?.Plugins.FaroSecure.getItem({key:'pairedDevice.v1'}).then(r => !!r.value)", 'The updated client lost its encrypted pairing')
    await openChat()
    await until(`document.querySelector('.thread')?.textContent.includes(${JSON.stringify(fixture.history)})`, 'Earlier history did not appear in the updated client')
  } else if (operation === 'desktop-open') {
    await clickDesktop("document.querySelector('.guest-open')")
    await clickDesktop(desktopButton('Take control', 'Tomar el control'))
    if (fixture.shared) {
      await until("!!document.querySelector('.guest-image img')?.naturalWidth && !!document.querySelector('#guest-text')", 'Android did not receive the shared monitor and paste permission')
      await until("['Shared PC screen', 'Pantalla compartida del PC'].includes(document.querySelector('#guest-heading')?.textContent)", 'Expected the shared PC monitor')
      await type('#guest-text', 'Faro Android · árbol y café 🎨')
      await clickDesktop(desktopButton('Insert text', 'Insertar texto'))
      await until("document.querySelector('#guest-text')?.value === ''", 'The shared monitor did not accept the Android paste')
    } else {
      await clickDesktop(desktopButton('Open editor', 'Abrir editor'))
      await until("document.querySelector('.guest-window')?.textContent.toLowerCase().includes('mousepad') && !!document.querySelector('.guest-image img')?.naturalWidth", 'Android did not display the live editor')
      await type('#guest-text', 'Faro Android · árbol y café')
      await clickDesktop(desktopButton('Insert text', 'Insertar texto'))
      await until("document.querySelector('.guest-window')?.textContent.includes('*')", 'The guest editor did not receive Android input')
    }
    await clickDesktop(desktopButton('Enlarge screen', 'Ampliar pantalla'))
    await until("document.querySelector('.guest-viewport').scrollWidth > document.querySelector('.guest-viewport').clientWidth", 'The Android viewport did not expand to the native image')
    await clickDesktop(desktopButton('Fit screen', 'Ajustar pantalla'))
    await until("document.querySelector('.guest-viewport').scrollWidth <= document.querySelector('.guest-viewport').clientWidth + 1", 'The editor did not fit back inside the Android viewport')
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
  } else if (operation === 'desktop-give') {
    await clickDesktop(desktopButton('Give Faro control', 'Dar el control a Faro'))
  } else if (operation === 'desktop-return') {
    await clickDesktop(desktopButton('Take control', 'Tomar el control'))
    const title = fixture.shared ? "['Shared PC screen', 'Pantalla compartida del PC'].includes(document.querySelector('#guest-heading')?.textContent)" : "document.querySelector('.guest-window')?.textContent.toLowerCase().includes('mousepad')"
    await until(`(${title}) && !!document.querySelector('.guest-image img')?.naturalWidth`, 'Android did not recover the editor after the base restart')
    await clickDesktop(desktopButton('Release desktop', 'Dejar el escritorio libre'))
    await clickDesktop("document.querySelector('.guest-desk header button')")
  } else if (operation === 'confirm' || operation === 'cancel') {
    const message = 'faro:GET /api/export:v1\n' + randomUUID() + '\n' + createHash('sha256').update('').digest('hex')
    const proof = await evaluate(`Capacitor.Plugins.FaroSecure.sign({message:${JSON.stringify(message)},lang:'en'})
      .then(r => ({signature:r.signature}), e => ({error:e.code}))`)
    if (operation === 'cancel') {
      if (proof?.error !== 'USER_CANCEL' || proof.signature) throw new Error('A canceled prompt must return without a signature.')
    } else if (!proof?.signature || !verifyDeviceSignature(fixture.publicKey, message, proof.signature) ||
               verifyDeviceSignature(fixture.publicKey, message + 'changed', proof.signature)) {
      throw new Error('Android approval did not verify against the key registered on Debian: ' + (proof?.error ?? 'signature'))
    }
  } else if (operation === 'send' || operation === 'send-upgraded') {
    await until("!document.querySelector('.stage[inert]') && !!document.querySelector('form.composer button.send:not(:disabled)')",'Android did not reconnect',18)
    if (await evaluate("document.querySelector('form.composer textarea').value") !== fixture.message) throw new Error('Android lost the draft')
    await evaluate("document.querySelector('form.composer button.send').click()")
    await until("document.querySelector('form.composer textarea')?.value === ''",'Android did not finish sending')
    if (operation === 'send') {
      const elapsed = await evaluate("Date.now() - window.faroTestReturnedAt")
      if (!Number.isFinite(elapsed) || elapsed < 0) throw new Error('Android did not report a foreground transition after suspension.')
      console.log(`Android activity resume to composer clearing: ${elapsed} ms.`)
    }
  } else if (operation === 'revoked') {
    await until("!!document.querySelector('.wl-setup')",'Revocation did not return Android to pairing')
    await until("Capacitor.Plugins.FaroSecure.getItem({key:'pairedDevice.v1'}).then(v=>!v.value)",'Android retained the revoked pairing')
  } else throw new Error('Unknown test operation.')
} finally { ws.close() }
