// Un Faro de mentira para rodar el corto: una persona inventada («Marta», Madrid), su semana, un banco que no existe
// (con ocho semanas de saldos, para que Finanzas tenga su marea), un Cofre con secretos de pega y un modelo con guion
// (demo/model.mjs). Nunca toca el Faro de nadie: datos en una
// carpeta temporal que se borra al salir, secretos en un archivo (no hay llavero), la carpeta de trabajo de los
// agentes también temporal (nunca ~/Faro/Trabajo) y SIN manos sobre la Mac.
//   cd server && FILM_LANG=es node ../scripts/film/demo/server.ts      (puerto 47831, token «devtoken»)
//
// Costuras del rodaje (solo aquí, con el token del rodaje y en 127.0.0.1; ningún camino del producto las usa). Cada una
// pide o deja lo mismo que haría Faro, con datos inventados, para que la tarjeta que se ve sea la de verdad:
//   POST /corto/pagar    la tarjeta de «pagar ahora» de payment_authorize, hecha por su propio describe() con una página
//                        de pago inventada (el navegador de los agentes solo llega a internet, y ahí habría una marca real)
//   POST /corto/manana   lo que deja en la Bitácora el encargo de comprar «mañana»: la tarea hecha y el pago, a las 9
//   POST /corto/sugerir  la propuesta de un agente para el tema que más sale (viajes), por el mismo camino que la de verdad
//   POST /corto/correo   la tarjeta de mail_send con su carta entera (solo para la imagen del README)
//   POST /corto/leidas   los avisos de «Faro ha terminado» de la víspera, ya vistos (ninguna ventana del rodaje está
//                        delante, así que el Faro del rodaje los da por no vistos)
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.FARO_SECRETS = 'file'
// Fechas, horas y cifras con una sola región, la de las ventanas del rodaje (shots/capture.mjs): sin ella el servidor
// diría «en-US» y el iPhone, que la toma de aquí al volver a cargar, mezclaría «November 17, 11:20 AM» con el
// «17 November, 11:20» de la Mac.
process.env.FARO_SYSTEM_LOCALE = process.env.FILM_LANG === 'en' ? 'en-GB' : 'es-ES'
// La carpeta de trabajo de los agentes, también de usar y tirar.
const workDir = mkdtempSync(join(tmpdir(), 'faro-corto-trabajo-'))
process.env.FARO_WORK_DIR = workDir
const R = resolve(dirname(fileURLToPath(import.meta.url)), '../../../server/src')
const { App } = await import(`${R}/app.ts`)
const { Auth } = await import(`${R}/api/auth.ts`)
const { createApi } = await import(`${R}/api/http.ts`)
const { attachSockets } = await import(`${R}/api/ws.ts`)
const { BankAdapters } = await import(`${R}/services/banking-providers.ts`)
const { LinkPreviews } = await import(`${R}/services/link-preview.ts`)
const { safeFetch } = await import(`${R}/tools/netguard.ts`)
const { BGE_M3, localEmbeddings } = await import(`${R}/services/local-embeddings.ts`)
const { say: sayServer, setLanguage } = await import(`${R}/i18n/index.ts`)
const { browserTools } = await import(`${R}/tools/browser.ts`)
const { proposeSuggestion, themeLabel } = await import(`${R}/services/agent-suggestions.ts`)

const EN = process.env.FILM_LANG === 'en'
const PORT = Number(process.env.PORT ?? 47831)
const MODEL = Number(process.env.MODEL_PORT ?? 47993)
const L = (es: string, en: string): string => (EN ? en : es)

const day = (n: number) => Math.floor((Date.now() - n * 86_400_000) / 1000)
const tx = (id: string, n: number, amount: string, description: string) => ({ id, posted: day(n), amount, description })
// Comercios inventados (ninguna marca real): lo que se ve en Finanzas es de Marta, que no existe. Octubre lleva el seguro
// de la casa, el taller y un tren: rodado a mediados de noviembre, va algo por debajo de octubre a estas alturas (lo que
// dicen a la vez Finanzas y el chat, que lo lee de aquí: demo/model.mjs monthWords).
const spend: [number, string, string][] = [
  [0, '-4.20', 'CAFE DEL PUERTO'], [0, '-62.35', 'MERCADO DE LA RIBERA'], [1, '-12.90', 'TAXI MADRID'], [1, '-38.00', 'FARMACIA SOL'], [2, '-54.99', 'LIBRERIA LA BRUJULA'],
  [2, '-9.99', 'RADIO MAREA PLUS'], [3, '-71.12', 'ULTRAMARINOS NORTE'], [4, '-23.50', 'RESTAURANTE LA LONJA'], [5, '-850.00', 'ALQUILER NOVIEMBRE'], [5, '-46.30', 'LUZ DEL ESTRECHO'],
  [6, '-15.00', 'CERCANIAS ABONO'], [7, '-33.80', 'MERCADO DE LA RIBERA'], [8, '-19.99', 'CINE EN CASA'], [9, '-120.00', 'AEROLINEAS ALISIOS MAD-TFN'], [9, '-8.40', 'PANADERIA ROSA'],
  [10, '-44.10', 'TALLER DE CERAMICA'], [11, '-27.60', 'RESTAURANTE EL FARO'], [12, '-58.20', 'MERCADO DE LA RIBERA'], [13, '-39.00', 'FIBRA ATLANTICA'], [14, '-200.00', 'TRANSFERENCIA A AHORRO'],
  [16, '-17.25', 'GASOLINERA LA ROSA'], [18, '-64.00', 'DENTISTA DR. MARIN'], [20, '-22.00', 'CINE DORE'], [24, '-49.90', 'MERCADO DE LA RIBERA'], [29, '-31.40', 'PAPELERIA TINTA'],
  [33, '-850.00', 'ALQUILER OCTUBRE'], [34, '-66.20', 'MERCADO DE LA RIBERA'], [35, '-89.40', 'ULTRAMARINOS NORTE'], [36, '-48.10', 'LUZ DEL ESTRECHO'], [37, '-389.00', 'SEGURO HOGAR ANUAL'],
  [38, '-95.00', 'DEPORTES CUMBRE'], [41, '-27.00', 'RESTAURANTE LA LONJA'], [42, '-245.00', 'TALLER MECANICO NORTE'], [44, '-39.00', 'FIBRA ATLANTICA'], [45, '-160.00', 'TREN MADRID VALENCIA'],
  [47, '-72.30', 'ULTRAMARINOS NORTE'], [52, '-19.99', 'CINE EN CASA'],
]
const bank = { name: 'Banco del Puerto', domain: 'bancodelpuerto.example' }
const feed = {
  errors: [],
  accounts: [
    { id: 'corriente', name: L('Cuenta corriente', 'Checking'), org: bank, currency: 'EUR', balance: '2840.55', 'balance-date': day(0), transactions: [tx('n1', 10, '2150.00', 'NOMINA ESTUDIO NORTE SL'), tx('n0', 40, '2150.00', 'NOMINA ESTUDIO NORTE SL'), ...spend.map(([n, a, d], i) => tx(`s${i}`, n, a, d))] },
    { id: 'ahorro', name: L('Ahorro', 'Savings'), org: bank, currency: 'EUR', balance: '9120.00', 'balance-date': day(0), transactions: [tx('a1', 14, '200.00', 'TRANSFERENCIA DESDE CORRIENTE')] },
    { id: 'tarjeta', name: L('Tarjeta de crédito', 'Credit card'), org: bank, currency: 'EUR', balance: '-312.40', 'balance-date': day(0), transactions: [tx('c1', 3, '-89.00', 'ALMACENES DEL SUR'), tx('c2', 6, '-223.40', 'HOTEL MIRADOR DEL TEIDE')] },
  ],
}

const dataDir = mkdtempSync(join(tmpdir(), 'faro-corto-'))
const wipe = () => { for (const d of [dataDir, workDir]) try { rmSync(d, { recursive: true, force: true }) } catch {} }
process.on('exit', wipe)
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0))
// Sin `realMac`: este Faro no puede abrir, leer ni pulsar nada de la Mac en la que se rueda.
const app = new App({ dataDir })
// Un idioma para todo este Faro (lo que escribe el servidor y lo que enseña la interfaz).
app.db.setSetting('ui.language', EN ? 'en' : 'es')
setLanguage(EN ? 'en' : 'es')
// «Buscar por significado en esta Mac» aparece listo y en uso en Ajustes › Modelo de IA sin descargar 635 MB durante el rodaje.
const demoLocal = localEmbeddings(app, { supported: true })
;(demoLocal as any).status = () => ({ supported: true, on: true, installed: true, state: 'ready', bytes: BGE_M3.bytes, inUse: true })
;(demoLocal as any).key = () => 'ready'
;(demoLocal as any).choice = () => ({
  supported: true,
  on: true,
  size: '635 MB',
  embedder: { model: 'mac/bge-m3-q8_0', onDevice: true, embed: async (texts: string[]) => texts.map(() => Array.from({ length: 64 }, (_, k) => (k === 0 ? 1 : 0))) },
})

// Cuatro artículos inventados (.example) con las acuarelas del propio corto, para enseñar el mosaico de lecturas y el Lector.
const MEDIA_DIR = process.env.FILM_MEDIA ?? ''
const articleHtml = (o: { title: string; desc: string; by: string; date: string; img?: string; paras: string[]; h2: string }) => `<!doctype html><html lang="${EN ? 'en' : 'es'}"><head><meta charset="utf-8"><title>${o.title}</title><meta name="description" content="${o.desc}"><meta name="author" content="${o.by}"><meta property="article:published_time" content="${o.date}T08:30:00Z">${o.img ? `<meta property="og:image" content="${o.img}">` : ''}</head><body><article><h1>${o.title}</h1><p class="byline">${o.by}</p><p>${o.paras[0]}</p><p>${o.paras[1]}</p><h2>${o.h2}</h2><p>${o.paras[2]}</p><p>${o.paras[3]}</p><p>${o.paras[4]}</p><p>${o.paras[5]}</p></article></body></html>`
const DEMO_ARTICLES: Record<string, () => { mime: string; bytes: Buffer }> = {
  'https://cuaderno.example/anaga.png': () => ({ mime: 'image/png', bytes: existsSync(join(MEDIA_DIR, 'anaga.png')) ? readFileSync(join(MEDIA_DIR, 'anaga.png')) : Buffer.alloc(0) }),
  'https://alisios.example/teide.png': () => ({ mime: 'image/png', bytes: existsSync(join(MEDIA_DIR, 'teide.png')) ? readFileSync(join(MEDIA_DIR, 'teide.png')) : Buffer.alloc(0) }),
  'https://senderosdeanaga.example/paso-1.png': () => {
    const f = join(MEDIA_DIR, `paso-1-${EN ? 'en' : 'es'}.png`)
    return { mime: 'image/png', bytes: existsSync(f) ? readFileSync(f) : Buffer.alloc(0) }
  },
  'https://senderosdeanaga.example/paso-2.png': () => {
    const f = join(MEDIA_DIR, `paso-2-${EN ? 'en' : 'es'}.png`)
    return { mime: 'image/png', bytes: existsSync(f) ? readFileSync(f) : Buffer.alloc(0) }
  },
  'https://cuaderno.example/senderos-anaga': () => ({
    mime: 'text/html; charset=utf-8',
    bytes: Buffer.from(
      articleHtml({
        title: L('Por los bosques de laurisilva de Anaga antes de que suba la bruma', 'Through Anaga’s laurel forest before the morning mist rises'),
        desc: L('El sendero circular de Cruz del Carmen, los miradores hacia Taganana y la mejor hora para caminar en calma.', 'The circular trail from Cruz del Carmen, viewpoints toward Taganana and the quietest hour to set off.'),
        by: 'Clara Mendoza',
        date: '2026-11-12',
        img: 'https://cuaderno.example/anaga.png',
        h2: L('Cuándo salir y qué mirar', 'When to set off and where to look'),
        paras: [
          L('Arriba, en el macizo de Anaga, el bosque terciario guarda la humedad del Atlántico entre helechos altos, brezos retorcidos y troncos antiguos cubiertos de musgo.', 'High on the Anaga massif, the tertiary cloud forest holds the Atlantic moisture among tall ferns, twisted heather and ancient moss-covered trunks.'),
          L('Conviene salir de Cruz del Carmen antes de las nueve, cuando el alisio aún deja ver toda la cresta hasta el mar.', 'Set out from Cruz del Carmen before nine, while the trade wind still leaves the whole ridge clear down to the sea.'),
          L('El tramo circular tarda unas tres horas a paso tranquilo y enlaza dos miradores naturales abiertos sobre los barrancos verdes del norte.', 'The circular loop takes around three easy hours at an unhurried pace and links two natural viewpoints high above the green northern ravines.'),
          L('Al bajar hacia el caserío conviene llevar una prenda ligera de abrigo en la mochila, porque la temperatura cambia en pocos minutos entre los claros de sol y la bóveda cerrada.', 'Bring a light layer in your daypack for the descent toward the hamlet, since the air shifts quickly between sunny clearings and deep canopy shade.'),
          L('Quien prefiera alargar la mañana puede desviarse veinte minutos por la pista forestal del Llano de los Loros, donde casi nunca se cruza nadie entre semana.', 'Anyone wishing to stretch the morning can detour twenty minutes along the Llano de los Loros track, which stays nearly empty on weekdays.'),
          L('De regreso en La Laguna todavía queda tiempo de sobra para almorzar sin prisa antes de que la bruma de la tarde cierre el puerto.', 'Back in La Laguna there is still plenty of time for an unhurried lunch before the afternoon mist settles over the mountain pass.'),
        ],
      }),
    ),
  }),
  'https://alisios.example/cielo-de-izana': () => ({
    mime: 'text/html; charset=utf-8',
    bytes: Buffer.from(
      articleHtml({
        title: L('Mirar el cielo limpio desde las cumbres de Izaña', 'Stargazing from the clear ridges of Izaña'),
        desc: L('Por qué el mar de nubes deja a oscuras la costa y despeja la alta montaña al anochecer.', 'How the sea of clouds dims the coast below and leaves the high ridge crystal clear at dusk.'),
        by: 'Tomás Vega',
        date: '2026-11-08',
        img: 'https://alisios.example/teide.png',
        h2: L('Por encima de las nubes', 'Above the cloud layer'),
        paras: [
          L('A más de dos mil metros de altitud, la capa estable de estratocúmulos actúa como una manta espesa que apaga por completo las luces de las ciudades costeras.', 'Above two thousand metres, the steady stratocumulus layer acts like a thick blanket that dims all coastal town lights below.'),
          L('Basta detenerse en cualquiera de los apartaderos orientados al sur media hora después de ponerse el sol para distinguir la Vía Láctea de horizonte a horizonte.', 'Stop at any south-facing pull-out half an hour after sunset and the Milky Way stands out cleanly from horizon to horizon.'),
          L('Incluso en otoño la noche cae fría en la dorsal, así que un termo caliente, guantes finos y calzado cerrado marcan toda la diferencia.', 'Even in autumn the ridge turns crisp after dusk, so a warm flask, thin gloves and closed shoes make all the difference.'),
          L('El cielo despejado de esta semana deja cuatro horas sin resplandor antes de la medianoche para observar a simple vista o con prismáticos.', 'This week’s clear sky leaves four full hours without glare before midnight for naked-eye or binocular stargazing.'),
          L('Conviene apagar las luces del coche nada más aparcar para no deslumbrar a quienes ya llevan rato adaptando la vista a la penumbra.', 'Switch off your headlights as soon as you park so you do not dazzle others whose eyes have already adjusted to the dark.'),
          L('El regreso hacia el norte baja entre pinos silenciosos con el mar de nubes iluminado apenas por las estrellas.', 'The drive back north winds down through quiet pines with the cloud sea faintly lit by starlight.'),
        ],
      }),
    ),
  }),
  'https://mirador.example/mesas-del-norte': () => ({
    mime: 'text/html; charset=utf-8',
    bytes: Buffer.from(
      articleHtml({
        title: L('Tres casas de comidas tranquilas en la costa norte', 'Three quiet lunch spots along the north coast'),
        desc: L('Pescado del día, papas antiguas y comedores pequeños sin prisa cerca de Garachico.', 'Catch of the day, heirloom potatoes and unhurried dining rooms near Garachico.'),
        by: 'Inés Morales',
        date: '2026-11-05',
        h2: L('Comer junto al muelle', 'Lunch by the harbour'),
        paras: [
          L('Lejos de las avenidas grandes, los comedores familiares del norte abren al mediodía con tres o cuatro platos del día escritos a tiza en la entrada.', 'Away from the busy promenades, small family dining rooms along the north coast open at noon with three or four chalk-written dishes.'),
          L('Conviene llegar hacia la una y media si se viene de caminar por el monte para encontrar mesa tranquila junto a la ventana.', 'Arrive around half past one after a morning hike to get an unhurried table right by the window.'),
          L('El caldo de pescado, el escaldón y las viejas a la espalda dependen siempre de cómo haya amanecido el Atlántico esa mañana.', 'Fish broth, gofio escaldón and local parrotfish always depend on how calm the Atlantic woke up that morning.'),
          L('Casi todas estas casas cierran los miércoles por descanso semanal y agradecen una llamada corta la víspera.', 'Nearly all of these spots close on Wednesdays for their weekly rest and appreciate a quick call the day before.'),
          L('De postre suele haber quesillo casero o fruta de huerta recogida en las laderas templadas del valle.', 'Dessert is usually homemade caramel quesillo or orchard fruit picked on the mild valley slopes.'),
          L('Después del café, el paseo marítimo de piedra negra invita a sentarse media hora frente a las olas antes de volver.', 'After coffee, the black-stone seafront path invites you to sit for half an hour watching the surf roll in.'),
        ],
      }),
    ),
  }),
  'https://cumbre.example/mochila-de-altura': () => ({
    mime: 'text/html; charset=utf-8',
    bytes: Buffer.from(
      articleHtml({
        title: L('Qué llevar en la mochila para subir sobre el mar de nubes', 'What to pack for a walk above the sea of clouds'),
        desc: L('Agua, cortavientos, protección solar de alta montaña y el calzado adecuado para piedra volcánica.', 'Water, windbreaker, high-altitude sun protection and footwear for volcanic rock.'),
        by: 'Martín Cabrera',
        date: '2026-11-02',
        h2: L('Ligero pero previsto', 'Light and prepared'),
        paras: [
          L('En apenas veinte kilómetros de carretera se pasa de la brisa templada del puerto al aire seco, frío y luminoso de las cañadas.', 'In barely twenty kilometres of mountain road you move from mild harbour air to dry, crisp, bright caldera wind.'),
          L('Lleva al menos litro y medio de agua por persona y calzado de suela firme con buen agarre para caminar sobre pumita suelta.', 'Pack at least a litre and a half of water per person and firm-soled shoes with solid grip for loose volcanic pumice.'),
          L('La radiación ultravioleta sube muy rápido con la altitud incluso en las mañanas frescas de noviembre, así que gorra y crema solar son imprescindibles.', 'Ultraviolet light climbs fast with altitude even on cool November mornings, making a sun hat and sunscreen essential.'),
          L('Guardar el resguardo del parque descargado en el teléfono sin depender de cobertura ahorra esperas innecesarias en el puesto de acceso.', 'Keeping the park pass saved offline on your phone avoids any signal trouble or waiting at the trailhead checkpoint.'),
          L('Un par de capas finas abrigan mejor que una chaqueta pesada y ocupan la mitad de espacio cuando empieza a calentar el sol.', 'Two thin breathable layers warm better than one bulky jacket and pack down small once the mid-morning sun warms the trail.'),
          L('Respeta siempre los senderos balizados para proteger la flora endémica que crece entre las coladas antiguas.', 'Always stay on waymarked footpaths to protect the fragile endemic plants growing across old lava flows.'),
        ],
      }),
    ),
  }),
}
;(app as any).previews = new LinkPreviews(join(dataDir, 'previews'), {
  fetch: async (url: string, init: RequestInit, maxBytes: number) => {
    const hit = DEMO_ARTICLES[url]
    if (hit) {
      const { mime, bytes } = hit()
      return { res: new Response(new Uint8Array(bytes), { status: bytes.length ? 200 : 404, headers: { 'content-type': mime } }), bytes, url }
    }
    return safeFetch(url, init, maxBytes)
  },
})

;(app.banking as any).adapters = new BankAdapters(async (url: URL) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://demo-user:demo-pass@bridge.simplefin.org/simplefin' : JSON.stringify(feed) }))
const auth = new Auth(app.db, { admin: 'devtoken', strong: 'devstrong', bridge: 'devbridge' })
let network: unknown = null
let lamparaDemo = false
const handle = createApi(app, auth, { get: () => network, set: (v: unknown) => (network = v) })
const server = createServer((req, res) => {
  if (req.url?.startsWith('/corto/')) return void seam(req, res)
  if (lamparaDemo && req.method === 'GET' && req.url?.startsWith('/api/model-usage')) {
    const now = new Date().toISOString()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        providerId: 'custom',
        providerLabel: L('Tope mensual', 'Monthly cap'),
        model: 'faro-demo',
        modelLabel: L('Modelo principal', 'Main model'),
        mode: 'api',
        tone: 'calm',
        balance: { remainingUsd: 18.4, totalUsd: 25, usedUsd: 6.6, currency: 'USD', source: 'budget', updatedAt: now },
        spend: { todayUsd: 0.24, monthUsd: 6.6, callsToday: 14, tokensToday: 48_200, capMonthlyUsd: 25, capUsd: 25, remainingCapUsd: 18.4, capPeriod: 'month' },
        refreshedAt: now,
      }),
    )
    return
  }
  void handle(req, res)
})
attachSockets(server, app, auth)

// ── Las costuras del rodaje ───────────────────────────────────────────────────────────────────────────────────────
const mainAgent = () => app.agents.list().find((a: any) => a.role === 'main')!
/** Las 9 de mañana (y unos minutos), en la hora de la Mac. */
const tomorrowAt = (h: number, m: number) => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(h, m, 0, 0); return d.toISOString() }
/** Una tarjeta de permiso de verdad en ese chat (gate/approvals.ts), y su id. */
const ask = (agentId: string, conversationId: string, action: any) => {
  const asked = app.approvals.ask({ agentId, conversationId, action, tainted: false, timeoutMs: 60 * 60_000 })
  asked.decided.catch(() => undefined)
  return { id: asked.approval.id }
}
const seams: Record<string, (body: any) => Promise<unknown> | unknown> = {
  // «Págalo ahora»: la tarjeta de payment_authorize, hecha por su describe() de verdad con una página de pago inventada.
  async pagar(body) {
    const main = mainAgent()
    const page = { url: 'https://tiendadelpuerto.example/checkout', text: L('Toalla de playa 19,95 €\nCrema solar SPF 50 14,95 €\nTotal 34,90 €', 'Beach towel €19.95\nSunscreen SPF 50 €14.95\nTotal €34.90') }
    const bridge = { call: async (method: string) => (method === 'location' ? { url: page.url } : method === 'text' ? { text: page.text } : {}) }
    const stub = new Proxy(app, { get: (t: any, k) => (k === 'bridge' ? bridge : t[k]) })
    const tool = browserTools.find((x: any) => x.name === 'payment_authorize')!
    const ctx = { app: stub, agent: main, conversationId: body.conversationId, depth: 0, background: false, signal: new AbortController().signal }
    const action = await tool.describe!({ merchant: 'Tienda del Puerto', amount: 34.9, currency: 'EUR', description: L('Toalla de playa y crema solar', 'Beach towel and sunscreen') }, ctx as any)
    return ask(main.id, body.conversationId, action)
  },
  // A la mañana siguiente: la tarea programada se hizo y pagó dentro de lo que ella autorizó (lo que dejan el runtime y
  // el botón de pagar en la Bitácora: tools/browser.ts spendAuthorization, con su título y el importe y el sitio
  // pagado en la fila), a las 9:00 y a las 9:12.
  manana(body) {
    const main = mainAgent()
    const did = app.activity.add(main.id, 'task', `Hizo «${String(body.title)}»`, { conversationId: body.conversationId })
    const merchant = 'Almacenes del Sur'
    const paid = app.activity.add(main.id, 'payment', sayServer('browserTools.pagoTofixedCurrencyEn', { toFixed: '54.90', currency: 'EUR', merchant }), { status: 'submitted', amountCents: 5490, currency: 'EUR', merchant, domain: 'almacenesdelsur.example', conversationId: body.conversationId })
    app.db.run('UPDATE activity SET created_at = ? WHERE id = ?', tomorrowAt(9, 0), did.id)
    app.db.run('UPDATE activity SET created_at = ? WHERE id = ?', tomorrowAt(9, 12), paid.id)
    return { ok: true }
  },
  // La propuesta de un agente: el tema que vuelve en sus chats es el viaje (el vuelo, el hotel, el Teide).
  sugerir() {
    const main = mainAgent()
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()
    const words = EN ? ['trip', 'flight', 'hotel'] : ['viaje', 'vuelo', 'hotel']
    const theme = { key: 'g:viajes', group: 'viajes', words, surface: words, episodes: [], stretches: 5, days: 5, firstAt: day(16), lastAt: day(0) }
    const tools = ['web', 'browser', 'calendar', 'tasks'].filter((t) => main.tools.includes(t))
    const spec = {
      name: 'Rumbo',
      glyph: 'compass',
      tagline: L('Tus viajes, de la idea a la maleta', 'Your trips, from the idea to the suitcase'),
      purpose: L(
        'Eres Rumbo, el agente de viajes de Marta: buscas vuelos y hoteles, sigues sus reservas y le preparas cada viaje con tiempo.',
        "You are Rumbo, Marta's travel agent: you look for flights and hotels, keep track of her bookings and get each trip ready in good time."
      ),
      skills: [],
      tools: [...tools, 'memory', 'notify'],
    }
    return proposeSuggestion(app, main, theme, spec, themeLabel(theme))
  },
  leidas() {
    const ids = app.db.all("SELECT id FROM notifications WHERE kind = 'reply'").map((r: any) => r.id)
    app.notifications.markSeen(ids)
    app.notifications.markRead(ids)
    return { ok: true, n: ids.length }
  },
  lampara(body) {
    lamparaDemo = Boolean(body?.on)
    return { ok: true, on: lamparaDemo }
  },
  // Para el README: un correo con su carta entera, tal como lo enseña mail_send (tools/apple.ts describe y mailDetails).
  correo(body) {
    const main = mainAgent()
    const to = L('Lucía Ortega <lucia@correo.example>', 'Lucía Ortega <lucia@correo.example>')
    const subject = L('Comida del jueves', 'Thursday lunch')
    const letter = L(
      'Hola, Lucía:\n\n¿Te va bien comer el jueves a las 14:00 en La Lonja? Vuelvo de Tenerife el miércoles por la noche, así que el jueves estoy libre todo el día.\n\nUn abrazo,\nMarta',
      'Hi Lucía,\n\nDoes lunch on Thursday at 2 pm at La Lonja work for you? I am back from Tenerife on Wednesday night, so I am free all day on Thursday.\n\nLove,\nMarta'
    )
    const action = { tool: 'mail_send', category: 'messages', tier: 2, title: sayServer('apple.enviarCorreoAWho', { who: 'Lucía Ortega', subject }), details: { Para: to, Asunto: subject, Mensaje: letter }, recipient: 'lucia@correo.example', app: 'Mail' }
    return ask(main.id, body.conversationId, action)
  },
}
async function seam(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
  if (req.method !== 'POST' || req.headers.authorization !== 'Bearer devtoken') return send(403, { error: 'no' })
  const name = req.url!.slice('/corto/'.length)
  const run = seams[name]
  if (!run) return send(404, { error: 'no' })
  let raw = ''
  for await (const part of req) raw += part
  try {
    send(200, await run(JSON.parse(raw || '{}')))
  } catch (e: any) {
    console.log(`costura ${name}:`, e?.stack ?? e)
    send(500, { error: String(e?.message ?? e) })
  }
}

server.listen(PORT, '127.0.0.1', async () => {
  await app.start()
  app.db.setSetting('user.name', 'Marta')
  app.db.setSetting('user.city', 'Madrid')
  app.db.setSetting('ui.language', EN ? 'en' : 'es')
  setLanguage(EN ? 'en' : 'es')
  app.db.setSetting('onboarding', 'done')
  // Nada de reflexión de memoria durante el rodaje: el modelo con guion no sabe reflexionar.
  app.db.setSetting('memory.reflectDelayMs', 86_400_000)
  await app.providers.configure('local', { baseUrl: `http://127.0.0.1:${MODEL}/v1`, enabled: true })
  const main = app.agents.list().find((a: any) => a.role === 'main')!
  app.agents.update(main.id, { provider: 'local', model: 'faro-demo' })
  const say = (what: string, e: any) => console.log(`siembra (${what}):`, e?.message ?? e)
  try {
    app.tasks.create({ agentId: main.id, title: L('Resumen de la semana', 'Your week in review'), instructions: 'Resume mi semana.', schedule: { type: 'daily', time: '09:00', days: [1] }, createdBy: 'agent' })
    app.notifications.send({ agentId: main.id, title: L('Tu vuelo a Tenerife sale mañana a las 9:40', 'Your flight to Tenerife leaves tomorrow at 9:40'), body: L('Sal de casa hacia las 7:30: hay obras en la M-40.', 'Leave home around 7:30: there are roadworks on the M-40.'), urgency: 'normal' })
    const { calendarTools } = await import(`${R}/tools/calendar.ts`)
    const create = calendarTools.find((x: any) => x.name === 'calendar_create_event')
    const ctx = { app, agent: main, depth: 0, background: false, conversationId: 'chat' }
    const at = (days: number, h: number, m = 0) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(h, m, 0, 0); return d }
    const ev = (title: string, days: number, h: number, m = 0, location?: string) => create.run({ calendarId: 'faro', title, start: at(days, h, m).toISOString(), end: at(days, h + 1, m).toISOString(), allDay: false, timeZone: 'Europe/Madrid', location }, ctx)
    await ev(L('Comida con Lucía', 'Lunch with Lucía'), 0, 14, 0, 'La Lonja')
    await ev(L('Clase de cerámica', 'Pottery class'), 0, 18, 30)
    await ev(L('Vuelo a Tenerife', 'Flight to Tenerife'), 1, 9, 40, 'Barajas T4')
    await ev(L('Cena con Ana y Pablo', 'Dinner with Ana and Pablo'), 1, 21, 0)
    await ev(L('Dentista', 'Dentist'), 3, 16, 30, 'Dr. Marín')
    await ev(L('Cumpleaños de mamá', "Mum's birthday"), 5, 13, 0)
    await ev(L('Revisión del coche', 'Car check-up'), 6, 10, 0)
    app.tasks.create({ agentId: main.id, title: L('Recordarte renovar el pasaporte', 'Remind you to renew your passport'), instructions: 'x', schedule: { type: 'once', at: at(3, 9).toISOString() }, createdBy: 'agent' })
  } catch (e) { say('semana', e) }
  // El Cofre: secretos de pega (la tarjeta es un número de prueba conocido; las contraseñas no abren nada).
  try {
    await app.vault.addLogin({ label: 'Banco del Puerto', domain: 'bancodelpuerto.example', username: 'marta.rios', password: 'solo-para-el-corto-1' })
    await app.vault.addLogin({ label: 'Aerolíneas Alisios', domain: 'alisios.example', username: 'marta@correo.example', password: 'solo-para-el-corto-2' })
    await app.vault.addLogin({ label: L('Luz del Estrecho', 'Luz del Estrecho'), domain: 'luzdelestrecho.example', username: 'marta@correo.example', password: 'solo-para-el-corto-3' })
    await app.vault.addCard({ label: L('Tarjeta de diario', 'Everyday card'), number: '4242424242424242', expMonth: '08', expYear: '2029', cvc: '123', name: 'MARTA RIOS' })
  } catch (e) { say('cofre', e) }
  try {
    const keep = (content: string, kind = 'fact', importance = 3) => app.memory.remember({ content, kind, importance, source: 'user' })
    keep(L('Prefiere ventanilla y volar por la mañana.', 'Prefers a window seat and morning flights.'), 'preference', 4)
    keep(L('Su madre cumple años el día 16; le gustan las peonías.', "Her mum's birthday is on the 16th; she loves peonies."), 'fact', 4)
    keep(L('Va a clase de cerámica los martes por la tarde.', 'Goes to pottery class on Tuesday evenings.'))
    keep(L('No toma café después de las cinco.', 'No coffee after five.'), 'preference')
  } catch (e) { say('memoria', e) }
  await app.banking.connect('simplefin', { setupToken: Buffer.from('https://bridge.simplefin.org/simplefin/claim/demo').toString('base64') }).catch((e: any) => say('banco', e))
  // Los movimientos, ya ordenados (lo que Faro haría preguntando): cada comercio inventado en su sitio.
  try {
    const kinds: [RegExp, string][] = [
      [/CAFE|RESTAURANTE|PANADERIA/, 'dining'], [/MERCADO|ULTRAMARINOS/, 'groceries'], [/TAXI|CERCANIAS|GASOLINERA/, 'transport'], [/ALQUILER/, 'home'], [/LUZ DEL|FIBRA/, 'utilities'],
      [/FARMACIA|DENTISTA/, 'health'], [/LIBRERIA|PAPELERIA|DEPORTES|ALMACENES/, 'shopping'], [/RADIO|CINE/, 'entertainment'], [/CERAMICA/, 'education'], [/AEROLINEAS|HOTEL/, 'travel'],
      [/NOMINA/, 'income'], [/TRANSFERENCIA/, 'transfer'],
    ]
    const data = await (app.banking as any).snapshot()
    for (const row of data.transactions) {
      const kind = kinds.find(([re]) => re.test(String(row.description ?? '').toUpperCase()))
      if (kind) await app.banking.categorize(row.id, kind[1])
    }
  } catch (e) { say('categorías', e) }
  // La marea de Finanzas (su neto, día a día) sale del historial de saldos, que solo guarda lo que Faro leyó: un Faro
  // recién nacido no tiene más que hoy. Aquí, lo que habría leído cada mañana de estas ocho semanas: el saldo de hoy,
  // deshaciendo hacia atrás los mismos movimientos inventados (lo que pasó después de cada día).
  try {
    const banking = app.banking as any
    const data = await banking.snapshot()
    const key = (d: Date) => d.toISOString().slice(0, 10)
    const today = key(new Date())
    const history: { date: string; totals: Record<string, number> }[] = []
    for (let n = 56; n >= 1; n--) {
      const date = key(new Date(Date.now() - n * 86_400_000))
      const totals: Record<string, number> = {}
      for (const a of data.accounts) {
        const after = data.transactions.filter((t: any) => t.accountId === a.id && t.date && t.date.slice(0, 10) > date).reduce((s: number, t: any) => s + t.amount, 0)
        totals[a.currency] = Math.round(((totals[a.currency] ?? 0) + a.balance - after) * 100) / 100
      }
      history.push({ date, totals })
    }
    await banking.write({ ...data, history: [...history, ...data.history.filter((h: any) => h.date === today)] })
  } catch (e) { say('marea', e) }
  // Un iPhone ya vinculado (solo la fila: nadie puede entrar con él).
  try {
    const { randomUUID, createHash } = await import('node:crypto')
    const ts = new Date().toISOString()
    app.db.run('INSERT INTO devices (id, name, platform, token_hash, secure_enclave, last_seen_at, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)', 'dev_corto', L('iPhone de Marta', "Marta's iPhone"), 'ios', createHash('sha256').update(randomUUID()).digest('hex'), ts, ts)
  } catch (e) { say('iphone', e) }
  console.log(`faro del corto en http://127.0.0.1:${PORT} · token devtoken · idioma ${EN ? 'en' : 'es'}`)
})
