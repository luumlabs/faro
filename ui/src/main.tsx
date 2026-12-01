// SPDX-License-Identifier: AGPL-3.0-only
// With the additional terms under section 7 of the license in NOTICE.md, at the root of the repository.
import { Capacitor } from '@capacitor/core'
import { lazy, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/base.css'
import './styles/shell.css'
import './styles/cards.css'
import './styles/bitacora.css'
import './styles/chat.css'
// Load the shared cascade in the same order for a cold launch and a newly opened chat.
import './art/art.css'
import './styles/explore.css'
import './styles/live.css'
import './styles/marks.css'
import './styles/senalado.css'
import './styles/articulos.css'
import './styles/model-usage.css'
import './styles/guest-desktop.css'
import './styles/plot.css'
import './styles/visual.css'
import './styles/deck.css'
import './styles/outline.css'
import './styles/plot-light.css'
import './styles/plot-paint.css'
import './styles/piezas-nuevas.css'
import './styles/quick.css'
import { Waiting } from './ui/Waiting.tsx'
import { t } from './i18n/index.ts'
import { Safe } from './ui/Safe.tsx'
import { startShell } from './api/shell.ts'
// La última: el iPhone, más recogido (gana a la hoja de cada pantalla).
import './styles/phone.css'

// «?still»: todo aparece ya en su sitio, sin esperar a las entradas lentas (capturas, pruebas, y quien lo prefiera).
if (new URLSearchParams(location.search).has('still')) document.documentElement.dataset.still = ''

// Con la ventana detrás de otra, minimizada u oculta (el panel de ⌥Espacio guardado), lo que se mueve solo se queda
// quieto: nadie lo mira y repintarlo gasta batería (art.css `data-away`).
// (Solo en la Mac se mira también el foco: en el iPhone la página no siempre dice tenerlo aunque esté delante.)
const inMac = 'faroDesktop' in window
const away = () => {
  if (document.hidden || (inMac && !document.hasFocus())) document.documentElement.dataset.away = ''
  else delete document.documentElement.dataset.away
}
for (const event of ['focus', 'blur']) window.addEventListener(event, away)
document.addEventListener('visibilitychange', away)
away()

// «#quick»: el panel de ⌥Espacio, en su propia ventana de la Mac. Se conecta solo y no arranca el armazón.
const ios = Capacitor.getPlatform() === 'ios'
const quick = location.hash === '#quick' && !Capacitor.isNativePlatform()
const App = lazy(() => import('./App.tsx').then(m => ({ default: m.App })))
const Quick = lazy(() => import('./views/Quick.tsx').then(m => ({ default: m.Quick })))
const StoreEdition = lazy(() => import('./views/StoreEdition.tsx').then(m => ({ default: m.StoreEdition })))
if (!quick) startShell()
// The last resort: anything that breaks while it is drawn leaves a way back, not a blank window on every device
// (ui/Safe.tsx). The conversation's rows and the panel's answer have their own, closer ones.
const broken = <Waiting line={t('ui.algoNoFunciona')} onRetry={() => location.reload()} />
const starting = <Waiting line={ios ? t('bienvenida.consultandoAcceso') : t('ui.conectando')} />
createRoot(document.getElementById('root')!).render(
  <Safe fallback={broken}>
    <Suspense fallback={starting}>{quick ? <Quick /> : ios ? <StoreEdition><App /></StoreEdition> : <App />}</Suspense>
  </Safe>,
)
