// El navegador de los agentes (el de verdad: desktop/src/agent-browser.ts) unido al Faro de mentira del rodaje, para
// que la vista en vivo del chat enseñe una página real. Ventanas ocultas, perfil propio dentro de work/, nunca el
// Faro de nadie. Lo empaqueta y lo lanza shots.ts.
import { app } from 'electron'
import { join } from 'node:path'
import { AgentBrowser } from '../../../desktop/src/agent-browser'

app.setName('FaroCortoNavegador')
app.setPath('userData', join(process.env.FILM_WORK!, '.shots', 'browser-profile'))
app.dock?.hide()
app.on('window-all-closed', () => undefined)
app.whenReady().then(() => {
  const browser = new AgentBrowser(`http://127.0.0.1:${process.env.FILM_PORT ?? 47831}`, 'devbridge')
  void browser.connect()
  console.log('navegador del corto: conectado')
})
