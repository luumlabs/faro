// El «modelo» del corto: un servidor compatible con OpenAI que responde con guion, para que lo que se ve en las
// capturas sea verosímil y siempre igual. No piensa nada ni llama a nadie.
//   FILM_LANG=es PORT=47993 PACE=5000 node scripts/film/demo/model.mjs
// Guiones (por una palabra del mensaje): «Teide» navega, «mes»/«month» dibuja gráficas, «mañana … maleta»/«tomorrow …
// suitcase» pide la compra por adelantado y programa la búsqueda de mañana, «maleta»/«suitcase» pide una compra,
// «ahora mismo»/«right now» paga ya (la tarjeta la pide la costura /corto/pagar del Faro del rodaje), «mañana»/«tomorrow»
// cuenta el día, «regalo»/«gift» recuerda, «facturas»/«invoices» cuenta lo que hizo en la Mac, «fotos»/«photos» le pasa
// una foto y un vídeo de la carpeta inventada de la Mac (FILM_MAC). Los títulos cortos de los chats salen de la misma
// palabra. PACE: milisegundos entre paso y paso del navegador (para poder mirarlo).
// Lo que cuenta de su mes (la gráfica y la frase) lo lee del banco inventado del Faro del rodaje (FILM_PORT), con las
// mismas cuentas que Finanzas: el chat y la pantalla de Finanzas salen juntos en el corto y no pueden contradecirse.
import { createServer } from 'node:http'
import { monthPace, rowsInCurrency } from '../../../ui/src/finanzas/model.ts'

const PORT = Number(process.env.PORT ?? 47993)
const PACE = Number(process.env.PACE ?? 5000)
const EN = process.env.FILM_LANG === 'en'
const L = (es, en) => (EN ? en : es)
const FARO = `http://127.0.0.1:${process.env.FILM_PORT ?? 47831}`
const LOCALE = EN ? 'en-GB' : 'es-ES'

const sse = (res, chunks, delay = Number(process.env.DELAY ?? 30)) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  let i = 0
  const tick = () => {
    if (i < chunks.length) {
      res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`)
      setTimeout(tick, delay)
    } else {
      res.write('data: [DONE]\n\n')
      res.end()
    }
  }
  tick()
}
const chunk = (delta, finish = null) => ({ id: 'cmpl-corto', object: 'chat.completion.chunk', model: 'faro-demo', choices: [{ index: 0, delta, finish_reason: finish }] })
const words = (text) => [...text.match(/\S+\s*/g).map((w) => chunk({ content: w })), chunk({}, 'stop')]
const call = (name, args) => [chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, 'tool_calls')]
const textOf = (m) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((p) => p.text ?? '').join(' ') : '')

// Lo que Faro abre: en español, Wikipedia; en inglés, Wikivoyage (la Wikipedia en inglés va estos días con sus avisos
// de recaudación tapando la página, y eso no es Faro).
const PAGES = EN ? ['https://en.wikivoyage.org/wiki/Teide_National_Park', 'https://en.wikivoyage.org/wiki/Tenerife'] : ['https://es.wikipedia.org/wiki/Teide', 'https://es.wikipedia.org/wiki/Parque_nacional_del_Teide']
const BROWSE = [
  ['browser_open', { url: PAGES[0] }],
  ['browser_scroll', { direction: 'down', pages: 1 }],
  ['browser_scroll', { direction: 'down', pages: 1 }],
  ['browser_open', { url: PAGES[1] }],
  ['browser_scroll', { direction: 'down', pages: 1 }],
  ['browser_scroll', { direction: 'down', pages: 1 }],
]
/** Lo que el Faro del rodaje sabe de su dinero (GET /api/banking, lo mismo que pide Finanzas). */
async function readBank() {
  const r = await fetch(`${FARO}/api/banking`, { headers: { authorization: 'Bearer devtoken' } })
  if (!r.ok) throw new Error(`/api/banking: ${r.status}`)
  const view = await r.json()
  if (!view.accounts?.length) throw new Error('el banco del rodaje aún no tiene cuentas')
  return view
}
const pad2 = (n) => String(n).padStart(2, '0')
/** Hoy en la hora de la Mac, como escribe los días el banco (AAAA-MM-DD). */
const todayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
/** La cuenta de la gráfica del mes (demo/server.ts la llama así). */
const CHECKING = L('Cuenta corriente', 'Checking')
/**
 * Su mes: el saldo de la cuenta corriente al final de cada día, del 1 a hoy (el de hoy menos lo que se movió después).
 * El día más alto es el de la nómina, el mismo que el de la marea de Finanzas.
 */
async function monthChart() {
  const view = await readBank()
  const account = view.accounts.find((a) => a.name === CHECKING)
  if (!account) throw new Error(`no está la cuenta «${CHECKING}»`)
  const rows = view.transactions.filter((t) => t.accountId === account.id && !t.pending && t.date)
  const now = new Date()
  const month = todayKey(now).slice(0, 8)
  const labels = []
  const values = []
  for (let d = 1; d <= now.getDate(); d++) {
    const after = rows.filter((t) => t.date.slice(0, 10) > `${month}${pad2(d)}`).reduce((s, t) => s + t.amount, 0)
    labels.push(String(d))
    values.push(Math.round((account.balance - after) * 100) / 100)
  }
  return {
    title: L('Tu mes en cifras', 'Your month in numbers'),
    charts: [{ type: 'line', title: L('Saldo de la cuenta', 'Account balance'), labels, series: [{ name: CHECKING, values }], format: 'currency', currency: account.currency }],
  }
}
/** Lo que lleva gastado este mes frente al anterior a estas alturas: la misma cuenta y la misma cifra que Finanzas. */
async function monthWords() {
  const view = await readBank()
  const now = new Date()
  const { spent, before, pace } = monthPace(rowsInCurrency(view.transactions, view.accounts, 'EUR'), new Date(`${todayKey(now)}T12:00:00`))
  const eur = (n) => new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(Math.round(n))
  const prev = new Intl.DateTimeFormat(LOCALE, { month: 'long' }).format(new Date(now.getFullYear(), now.getMonth() - 1, 1))
  const diff = before === null ? 0 : Math.abs(before - spent)
  if (pace === 'less' || pace === 'muchLess') return L(`Vas bien: llevas ${eur(spent)} este mes, ${eur(diff)} menos que en ${prev} a estas alturas.`, `You're doing well: ${eur(spent)} so far this month, ${eur(diff)} less than ${prev} by this point.`)
  if (pace === 'more' || pace === 'muchMore') return L(`Llevas ${eur(spent)} este mes, ${eur(diff)} más que en ${prev} a estas alturas.`, `${eur(spent)} so far this month, ${eur(diff)} more than ${prev} by this point.`)
  if (pace === 'same') return L(`Llevas ${eur(spent)} este mes, más o menos lo mismo que en ${prev} a estas alturas.`, `${eur(spent)} so far this month, about the same as ${prev} by this point.`)
  return L(`Llevas ${eur(spent)} este mes.`, `${eur(spent)} so far this month.`)
}
/** Mañana a las 9:00 en la hora de la Mac, en ISO 8601 con su zona (lo que pide task_schedule). */
function tomorrowAtNine() {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(9, 0, 0, 0)
  const off = -d.getTimezoneOffset()
  const pad = (n) => String(Math.abs(n)).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:00:00${off >= 0 ? '+' : '-'}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`
}
// La carpeta de la Mac del rodaje (shots.ts la llena con lo que pinta el corto: una acuarela del Teide y el haz en vídeo).
const MAC = process.env.FILM_MAC ?? ''
const MEDIA = { photo: L('Teide al amanecer.heic', 'Teide at dawn.heic'), video: L('Subida al Teide.mp4', 'Teide climb.mp4') }
const FILES = { title: L('Del Teide', 'From the Teide'), charts: [{ type: 'files', items: [{ path: `${MAC}/${MEDIA.photo}` }, { path: `${MAC}/${MEDIA.video}` }] }] }
const ARTICLES = {
  charts: [
    {
      type: 'links',
      items: [
        {
          url: 'https://cuaderno.example/senderos-anaga',
          note: L('Crónica · El sendero circular de Cruz del Carmen y la mejor hora antes de la bruma.', 'Feature · The circular trail from Cruz del Carmen and the best hour before the mist.'),
          quote: L('Conviene salir de Cruz del Carmen antes de las nueve, cuando el alisio aún deja ver toda la cresta hasta el mar.', 'Set out from Cruz del Carmen before nine, while the trade wind still leaves the whole ridge clear down to the sea.'),
          highlights: [
            L('Tres horas a paso tranquilo entre helechos y laurisilva.', 'Three easy hours through ferns and laurel forest.'),
            L('Lleva una capa ligera para bajar hacia Taganana.', 'Bring a light layer for the descent toward Taganana.'),
          ],
        },
        {
          url: 'https://alisios.example/cielo-de-izana',
          note: L('Cumbres · Mirar las estrellas sobre el mar de nubes.', 'High ridge · Stargazing above the sea of clouds.'),
        },
        {
          url: 'https://mirador.example/mesas-del-norte',
          note: L('Mesa · Tres comedores tranquilos junto al muelle.', 'Dining · Three unhurried spots near the harbour.'),
        },
        {
          url: 'https://cumbre.example/mochila-de-altura',
          note: L('Guía · Agua, abrigo y calzado para piedra volcánica.', 'Guide · Water, layers and grippy soles for volcanic rock.'),
        },
      ],
    },
  ],
}
const SLIDES = {
  title: L('Tres días en Tenerife', 'Three days in Tenerife'),
  subtitle: L('Sin prisas, entre el bosque húmedo y la cumbre', 'Unhurried days between cloud forest and summit'),
  slides: [
    {
      layout: 'cards',
      title: L('Tres días a buen ritmo', 'Three unhurried days'),
      subtitle: L('Mañanas al aire libre y tardes tranquilas junto al mar', 'Mornings outdoors and calm afternoons by the sea'),
      items: [
        {
          badge: L('Jueves', 'Thursday'),
          title: L('La Laguna y Anaga', 'La Laguna & Anaga'),
          detail: L('Paseo temprano entre laurisilva y almuerzo frente a la costa norte.', 'Early walk through laurel forest and lunch by the north coast.'),
          tone: 'good',
        },
        {
          badge: L('Viernes', 'Friday'),
          title: L('Las Cañadas y el Teide', 'Cañadas & Mount Teide'),
          detail: L('Teleférico a media mañana y mirador de Izaña al caer la tarde.', 'Mid-morning cable car and Izaña viewpoint at dusk.'),
          tone: 'accent',
        },
        {
          badge: L('Sábado', 'Saturday'),
          title: L('Garachico y regreso', 'Garachico & flight home'),
          detail: L('Charcos naturales por la mañana antes de volver al aeropuerto.', 'Natural sea pools in the morning before heading to the airport.'),
        },
      ],
    },
    {
      layout: 'choice',
      title: L('¿Qué ruta dejamos lista para el jueves?', 'Which route shall we set up for Thursday?'),
      subtitle: L('Las dos salen temprano antes de la bruma y vuelven a la hora de comer.', 'Both set off early before the mist and finish in time for lunch.'),
      asunto: 'ruta-jueves',
      options: [
        {
          label: L('Bosque de Anaga', 'Anaga cloud forest'),
          detail: L('Circular suave de 3 h desde Cruz del Carmen con vistas al mar.', 'Gentle 3 h loop from Cruz del Carmen with sea views.'),
          recommended: true,
          entonces: L('Apuntar la ruta de Anaga para el jueves a las 8:30', 'Schedule the Anaga route for Thursday at 8:30'),
        },
        {
          label: L('Roques de García', 'Roques de García'),
          detail: L('Sendero volcánico llano de 2 h al pie del Teide.', 'Flat 2 h volcanic trail at the foot of Mount Teide.'),
          entonces: L('Apuntar Roques de García para el jueves a las 9:00', 'Schedule Roques de García for Thursday at 9:00'),
        },
      ],
    },
    {
      layout: 'callout',
      kicker: L('Todo en orden', 'All in place'),
      title: L('Vuelo mañana a las 9:40 desde la T4', 'Flight tomorrow at 9:40 from Terminal 4'),
      body: L('Sal de casa hacia las 7:30 por las obras en la M-40.', 'Leave home around 7:30 to clear the M-40 roadworks.'),
      tone: 'good',
    },
  ],
}
const PROOF = {
  mode: 'proof',
  title: L('Pase del sendero confirmado', 'Trail pass confirmed'),
  images: [
    {
      image: 'https://senderosdeanaga.example/paso-1.png',
      label: L('Paso 1', 'Step 1'),
      caption: L('Cupo del jueves a las 9:00', 'Thursday 9:00 am slot'),
      detail: L('Elegí el turno temprano con plazas libres.', 'Picked the early slot with open spaces.'),
    },
    {
      image: 'https://senderosdeanaga.example/paso-2.png',
      label: L('Paso 2', 'Step 2'),
      caption: L('Resguardo #AT-418 guardado', 'Pass #AT-418 saved'),
      detail: L('A nombre de Marta Ríos, sin coste.', 'In Marta Ríos’s name, free of charge.'),
    },
  ],
}
const ERRAND = {
  what: L('la maleta de cabina', 'the cabin suitcase'),
  title: L('Buscar la maleta de cabina', 'Look for the cabin suitcase'),
  instructions: L(
    'Busca la maleta de cabina que vio Marta. Si en alguna tienda cuesta menos de 60 € con envío, cómprala con la autorización que dio; si no, cuéntale lo que encontraste.',
    'Look for the cabin suitcase Marta saw. If a store has it for under €60 with delivery, buy it under the yes she gave; if not, tell her what you found.'
  ),
}
/** El título corto de un chat, por lo que se habló (agents/titles.ts lo pide sin herramientas). */
const TITLES = [
  [/teide.*(fotos|photos)|(fotos|photos).*teide/, L('Fotos del Teide', 'Teide photos')],
  [/lecturas|reads/, L('Lecturas de la isla', 'Island reads')],
  [/láminas|laminas|slides/, L('Tres días en Tenerife', 'Three days in Tenerife')],
  [/pase.*sendero|trail pass/, L('Pase de Anaga', 'Anaga trail pass')],
  [/teide/, L('Subir al Teide', 'Climbing Mount Teide')],
  [/(mañana|tomorrow).*(maleta|suitcase)/, L('Maleta de cabina', 'Cabin suitcase')],
  [/maleta|suitcase/, L('Maleta de cabina', 'Cabin suitcase')],
  [/ahora mismo|right now/, L('Toalla y crema solar', 'Towel and sunscreen')],
  [/\b(mes|month)\b/, L('Mi mes en cifras', 'My month so far')],
  [/regal|gift/, L('Regalo para mamá', 'A gift for Mum')],
  [/facturas|invoices/, L('Facturas de octubre', 'October invoices')],
  [/lucía|lucia/, L('Comida con Lucía', 'Lunch with Lucía')],
]
const SAY = {
  browse: L(
    'Ya lo he mirado. Para subir al pico hace falta un permiso gratuito del parque, y se agota con semanas de antelación; el teleférico te deja a 3.555 metros sin él. ¿Te lo pido para el jueves?',
    'I had a look. The summit needs a free permit from the park, and it books out weeks ahead; the cable car takes you to 3,555 metres without one. Shall I request it for Thursday?'
  ),
  tomorrow: L(
    'Mañana a las 9:40 sale tu vuelo a Tenerife desde Barajas, T4. Sal de casa hacia las 7:30: hay obras en la M-40. Por la noche cenas con Ana y Pablo.',
    'Tomorrow at 9:40 your flight to Tenerife leaves from Barajas, T4. Leave home around 7:30: there are roadworks on the M-40. In the evening, dinner with Ana and Pablo.'
  ),
  buy: L('Te lo pregunto aquí abajo. En cuanto digas que sí, la compro.', 'I am asking you just below. Say yes and I will buy it.'),
  gift: L('Peonías. Cumple el lunes, y le gustan desde siempre. ¿Te encargo un ramo para que llegue ese día?', 'Peonies. Her birthday is on Monday, and she has always loved them. Shall I order a bunch to arrive that day?'),
  errand: L(
    'Dame la autorización desde ahora: mañana a las 9 la busco y, si está por menos de 60 €, la compro.',
    "Give me your yes now, and I'll look tomorrow at 9. Under €60, I buy it."
  ),
  errandYes: L('Hecho. Mañana a las 9 me pongo con ella.', "Done. I'll get on it tomorrow at 9."),
  mail: L('Te la enseño entera antes de enviarla.', 'Here it is in full before I send it.'),
  payNow: L('Te lo pido aquí abajo.', "I'm asking you below."),
  invoices: L('Hecho: 7 facturas en la hoja Gastos 2026, pestaña Octubre.', 'Done: 7 invoices in the Expenses 2026 sheet, October tab.'),
  files: L('Aquí las tienes: la foto del amanecer y el vídeo de la subida.', 'Here they are: the sunrise photo and the video of the climb.'),
  articles: L('Te he reunido cuatro lecturas tranquilas; toca cualquiera para leerla aquí al lado.', 'I gathered four quiet reads for you; tap any card to read it right beside the chat.'),
  slides: L('Te lo he armado en tres láminas; en la segunda puedes elegir la ruta del jueves.', 'Here it is in three slides; on the second one you can pick Thursday’s route.'),
  slideChosen: L('Perfecto, dejo apuntado el bosque de Anaga para el jueves a las 8:30.', 'Great — I have set the Anaga cloud forest for Thursday at 8:30.'),
  proof: L('Listo: ya tienes el pase gratuito del jueves a las 9:00 (#AT-418).', 'All set: your free pass for Thursday at 9:00 (#AT-418) is confirmed.'),
  hello: L('Aquí estoy. Dime.', 'I am here. Tell me.'),
  done: L('Hecho.', 'Done.'),
}

createServer((req, res) => {
  if (req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'faro-demo', object: 'model' }] }))
  }
  if (req.url.endsWith('/embeddings')) {
    let embRaw = ''
    req.on('data', (d) => (embRaw += d))
    req.on('end', () => {
      const inp = JSON.parse(embRaw || '{}').input
      const list = Array.isArray(inp) ? inp : [inp ?? '']
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: list.map((_, index) => ({ object: 'embedding', index, embedding: Array.from({ length: 64 }, (__, k) => (k === 0 ? 1 : 0)) })) }))
    })
    return
  }
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = body.messages ?? []
    const last = msgs.at(-1)
    const sys = textOf(msgs.find((m) => m.role === 'system'))
    const lastUserAt = msgs.map((m) => m.role).lastIndexOf('user')
    const t = textOf(msgs[lastUserAt]).split('<contexto>')[0].split('<context>')[0].toLowerCase()
    const ran = msgs.slice(lastUserAt).filter((m) => m.role === 'tool').length
    console.log(`[corto] ${req.url} last=${last?.role} tools=${(body.tools ?? []).length} ran=${ran} «${t.slice(0, 70).replace(/\n/g, ' ')}»`)
    // Quien interpreta la confianza de compras espera JSON y nada más.
    if (sys.includes('confianza de compras')) return sse(res, [chunk({ role: 'assistant', content: JSON.stringify({ decision: 'none', reply: SAY.done }) }), chunk({}, 'stop')])
    // El título corto de un chat: de dos a cinco palabras de lo que se habló.
    if (sys.includes('títulos cortos')) {
      const all = msgs.filter((m) => m.role === 'user').map(textOf).join(' ').toLowerCase()
      return sse(res, words(TITLES.find(([re]) => re.test(all))?.[1] ?? '-'))
    }
    // Sin herramientas preguntan los de dentro (memoria, títulos): un JSON vacío y válido, o una palabra.
    if (!(body.tools ?? []).length) return sys.includes('JSON') ? sse(res, [chunk({ role: 'assistant', content: JSON.stringify({ facts: [], episode: { title: L('Charla', 'Chat'), summary: '- ' + L('Conversación breve.', 'A short chat.'), open_loops: [] }, used_memories: [], agent_notes: [], followups: [] }) }), chunk({}, 'stop')]) : sse(res, words(SAY.done))
    // su sí a una tarjeta o su elección en una lámina vuelve como un mensaje de su parte: Faro solo lo confirma
    if (/^\[respuesta a tu pregunta/.test(t)) return sse(res, words(SAY.slideChosen), 45)
    if (/^\[(tu persona|your person) (aprobó|approved)/.test(t)) return sse(res, words(ran ? SAY.done : SAY.errandYes), 55)
    if (t.includes('lecturas') || t.includes('reads')) return ran ? sse(res, words(SAY.articles), 55) : sse(res, call('show_chart', ARTICLES))
    if (t.includes('láminas') || t.includes('laminas') || t.includes('slides')) return ran ? sse(res, words(SAY.slides), 55) : sse(res, call('show_slides', SLIDES))
    if (t.includes('pase') || t.includes('trail pass')) return ran ? sse(res, words(SAY.proof), 55) : sse(res, call('show_image', PROOF))
    // pasarle sus fotos lleva un momento (el Faro del rodaje las copia y las convierte)
    if (t.includes('fotos') || t.includes('photos')) return ran ? sse(res, words(SAY.files), 55) : setTimeout(() => sse(res, call('show_chart', FILES)), 2600)
    if (t.includes('teide')) {
      if (ran >= BROWSE.length) return sse(res, words(SAY.browse), 55)
      return setTimeout(() => sse(res, call(...BROWSE[ran])), ran === 0 ? 600 : PACE)
    }
    if (/(mañana|tomorrow).*(maleta|suitcase)/.test(t)) {
      if (ran === 0) return sse(res, call('purchase_authorize', { what: ERRAND.what, max_amount: 60, currency: 'EUR' }))
      if (ran === 1) return sse(res, call('task_schedule', { title: ERRAND.title, instructions: ERRAND.instructions, when: tomorrowAtNine(), en_esta_conversacion: true }))
      // con su sí ya dado (la tarjeta respondida vuelve como un resultado más), solo lo confirma
      return sse(res, words(ran === 2 ? SAY.errand : SAY.errandYes), 55)
    }
    if (t.includes('lucía') || t.includes('lucia')) return sse(res, words(SAY.mail), 55)
    if (t.includes('ahora mismo') || t.includes('right now')) return sse(res, words(SAY.payNow), 55)
    // pasar siete facturas a la hoja lleva su rato (el corto lo pinta en la Mac): antes, solo lo que pidió y Faro trabajando
    if (t.includes('facturas') || t.includes('invoices')) return setTimeout(() => sse(res, words(SAY.invoices), 55), 2600)
    if (/\b(mes|month)\b/.test(t)) {
      return (ran ? monthWords().then((said) => sse(res, words(said), 55)) : monthChart().then((chart) => sse(res, call('show_chart', chart)))).catch((e) => {
        console.log('[corto] el mes:', e?.message ?? e)
        res.writeHead(500)
        res.end()
      })
    }
    if (t.includes('maleta') || t.includes('suitcase')) return ran ? sse(res, words(SAY.buy), 55) : sse(res, call('purchase_authorize', { what: L('una maleta de cabina', 'a cabin suitcase'), max_amount: 60, currency: 'EUR' }))
    if (t.includes('mañana') || t.includes('tomorrow')) return sse(res, words(SAY.tomorrow), 55)
    if (t.includes('regal') || t.includes('gift')) return sse(res, words(SAY.gift), 55)
    return sse(res, words(last?.role === 'tool' ? SAY.done : SAY.hello))
  })
}).listen(PORT, '127.0.0.1', () => console.log(`[corto] modelo con guion en http://127.0.0.1:${PORT}/v1 · ${EN ? 'en' : 'es'}`))
