// El corto de Faro, de principio a fin: qué se pinta en cada instante y el acabado común (panorámico, viñeta, grano).
//
// GUION (108,3 s, 1920×1080, 30 fps). Una sola imagen de principio a fin: NOCHE EN EL MAR, y un faro.
//
//   0,0 –  9,8   LA NOCHE. Papel oscuro (el modo oscuro de la app), en panorámico. Muy cerca, una persona en un bote
//                pequeño, vencida hacia delante, con un farolillo que no alumbra nada. La cámara se aleja despacio y
//                descubre lo que la rodea, flotando hasta el horizonte: sobres, facturas, recordatorios, avisos,
//                pestañas. El farolillo se va apagando. Solo el mar de fondo y unas notas sueltas.
//                Rótulo (3,3 – 8,9 s, en la franja de abajo): «Too much to keep afloat.» / «Demasiado que mantener a flote.»
//   9,8          A lo lejos se enciende el faro (el de la app, con sus mismos trazos). Entra el motivo de la música.
//  10,3 – 19,6   EL HAZ. Baja barriendo el mar hacia nosotros, y por donde pasa las cosas se ordenan: el sobre se
//                cierra, se sella y sale volando hacia la luz; la factura recibe su visto bueno; el recordatorio se
//                posa en su día del calendario; las pestañas de más se cierran; el aviso pendiente queda atendido; y
//                cada cosa, ya en orden, se va como una chispa hacia la linterna. La cámara baja a verlo de cerca.
//                Ella se endereza, alza la mano, iza la vela.
//                Rótulo (13,6 – 20,2 s): «A light that works for you.» / «Una luz que trabaja por ti.»
//  19,6 – 32,4   EL AMANECER. La otra cuña del haz da la vuelta por arriba y el día llega DETRÁS de ella: dos abanicos
//                de papel claro (el modo claro de la app) que se abren desde la linterna. Las franjas del panorámico
//                se abren con él. El bote navega hacia la orilla; la cámara lo sigue hasta el faro.
//  32,4 – 37,4   EL PAPEL. El cielo y el mar se van; queda el faro, tinta y aguada sobre papel, con su haz girando.
//                Rótulo (31,7 – 34,5 s): «All calm.» / «Todo en calma.» (lo que dice la Bitácora de la app en un día así).
//                Baja a su sitio y resulta ser el de la app: la ventana aparece a su alrededor.
//                Rótulo (34,9 s): «This is Faro. It lives on your Mac.» / «Esto es Faro. Vive en tu Mac.»
//  37,4 – 78,0   LA APP, VIVA (capturas reales, datos inventados; lo que se mueve encima lo pinta el corto). Un faro
//                pequeño se queda abajo a la izquierda y es su haz, al barrer, el que trae cada pantalla; la cámara
//                se acerca despacio a lo que importa en cada una:
//                · dia       37,4  La Bitácora entera: la cámara baja y «Lo que viene» se despliega.
//                                                                                   «It knows what your day holds.»
//                · vivo      40,4  El chat con la página en vivo: se desplaza, el puntero de Faro se desliza hasta
//                                  un enlace y pulsa, la página cambia; un cerco de tinta rodea «Tomar el control».
//                                                                                   «It browses for you, and you can watch.»
//                · mac       44,3  Pintado: una hoja de cálculo sin marca que el puntero de Faro rellena fila a fila,
//                                  la píldora de arriba («Faro está usando tu Mac · Esc para parar», con un cerco en
//                                  «Esc») y, a la derecha, su chat de verdad con lo que pidió y lo que hizo.
//                                                                                   «It uses your Mac's apps. Esc stops it.»
//                · grafica   48,5  Una gráfica se traza en la conversación y ella la explora: la luz del faro cae
//                                  sobre un día, con su ficha.                     «It keeps an eye on your money.»
//                · finanzas  50,8  …otro barrido, y Finanzas: la marea de su neto y el pulso del mes se trazan, y
//                                  al leer un día de la marea la cifra grande pasa a ser la de ese día. (el mismo rótulo)
//                · sugiere   53,2  En la Bitácora, Faro propone un agente para los viajes: su emblema se dibuja trazo
//                                  a trazo, ella pulsa «Crear» y aparece su chat. «It suggests a specialist when one would help.»
//                · recuerda  56,8  Una pregunta, y la respuesta llega línea a línea. «It remembers what matters to you.»
//                · bolsillo  59,7  La ventana se aparta y entra el iPhone con la misma conversación.
//                                                                                   «On your Mac. In your pocket.»
//                · archivos  62,5  En el iPhone, le pide las fotos del Teide de su Mac: llegan una foto y un vídeo, que
//                                  se ve allí mismo (una línea de tinta cuenta lo que lleva); ella toca «Compartir».
//                                                                                   «It brings you anything from your Mac.»
//                · pagar     65,7  La tarjeta de pagar ya: el total, el sitio; ella toca «Pagar · Face ID» y se
//                                  ilumina.                                         «It pays only with your yes.»
//                · encargo   69,1  «Mañana mira si encuentras la maleta… y cómprala»: la tarjeta con su tope (subrayado);
//                                  ella dice que sí; pasa una noche (la luz baja, el haz del faro pequeño da una vuelta);
//                                  y a la mañana, en la Bitácora, el pago hecho, subrayado.
//                                                                                   «Your yes can wait for the right price.»
//                · cofre     74,9  Contraseñas y tarjetas: «…nunca las veo.», subrayado.
//                                                                                   «And your secrets stay yours.»
//  78,0 – 86,8   EL CIERRE. Un último barrido deja el papel limpio, y mientras barre el faro pequeño ya sube al centro y
//                crece, con su haz girando sobre la aguada de luz de la app y el bote varado a su pie; debajo «Faro»,
//                una línea («A quiet light for everything you carry.» / «Una luz tranquila para todo lo que llevas.») y
//                «Mac · iPhone · iPad». El motivo vuelve entero y, por fin, baja a casa; vuelve el mar. Funde a negro.
//
// Los tiempos exactos salen de timing.ts (la imagen y la música los comparten); los rótulos, de text.ts.
import { BARS, clamp, DAY, ease, H, NIGHT, seg, smooth, W, bell } from './engine/core.ts'
import { beam, lampOf, lighthouse } from './engine/ink.ts'
import { finish, paperOver, title, type Ctx } from './engine/paint.ts'
import { background, drawApp, drawLanding, initApp, type Loader } from './scenes/app.ts'
import { drawClose } from './scenes/close.ts'
import { drawSea, initSea } from './scenes/sea.ts'
import { APP0, CLOSE0, DAWN0, DAWN1, DURATION, LAMP_ON, LAND0, sweepAt } from './timing.ts'
import { WORDS, type Lang, type Words } from './text.ts'

export { DURATION }
let words: Words = WORDS.en
let captions = true
/** Sin rótulos (para sacar un fotograma limpio). */
export const setCaptions = (on: boolean): void => { captions = on }

export async function initFilm(lang: Lang, load: Loader): Promise<void> {
  words = WORDS[lang]
  initSea()
  await initApp(lang, load, words)
}

export function drawFilm(ctx: Ctx, t: number, frame: number): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
  ctx.clearRect(0, 0, W, H)
  let bars = 0
  let vignette = 0.2
  let grain = 0.05
  if (t < LAND0) {
    const day = drawSea(ctx, t, frame)
    paperOver(ctx, 0.9)
    // las franjas se abren con el día
    bars = BARS * (1 - ease.io(seg(t, DAWN0 + 2.4, DAWN1 - 2.2)))
    vignette = 0.62 - day * 0.42
    grain = 0.085 - day * 0.035
  } else if (t < APP0) drawLanding(ctx, t, frame)
  else if (t < CLOSE0) drawApp(ctx, t, frame)
  else drawClose(ctx, t, frame, words)
  finish(ctx, { frame, bars, vignette, grain })
  // los rótulos de la noche van en la franja de abajo, fuera de la imagen
  if (bars > 1 && captions) {
    const y = H - BARS / 2 + 2
    const a = Math.min(1, bars / BARS)
    title(ctx, words.night, W / 2, y, 40, NIGHT.ink, bell(t, 3.3, 4.7, LAMP_ON - 2.1, LAMP_ON - 0.9) * a * 0.92, 0.6)
    const l0 = sweepAt(0) + 0.4
    title(ctx, words.light, W / 2, y, 40, NIGHT.ink, bell(t, l0, l0 + 1.6, l0 + 5.2, l0 + 6.6) * a * 0.92, 0.6)
  }
  // ya de día, sobre el agua clara: lo que dice la Bitácora cuando no hay nada que te espere
  if (captions && t < LAND0 + 1) title(ctx, words.calm, W / 2, 936, 46, DAY.ink, bell(t, DAWN1 - 0.7, DAWN1 + 0.5, LAND0 - 0.3, LAND0 + 0.5) * 0.9, 0.3)
  // se abre desde negro y se cierra a negro
  const black = 1 - Math.min(ease.io(seg(t, 0.3, 2.6)), 1 - seg(t, DURATION - 1.3, DURATION - 0.15))
  if (black > 0) {
    ctx.fillStyle = `rgba(0,0,0,${clamp(black)})`
    ctx.fillRect(0, 0, W, H)
  }
}

/**
 * La tarjeta de título del corte corto del README (render.ts --cut … --title-card), un segundo: el papel de la app, el
 * faro pequeño con su haz y una línea («Faro, en 40 segundos»). GitHub no deja poner cartel a un vídeo: es su primer
 * fotograma. `u`: 0–1 a lo largo del segundo.
 */
export function titleCard(ctx: Ctx, text: string, u: number, frame: number): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
  background(ctx)
  const p = { x: W / 2, y: 600, k: 2.6 }
  beam(ctx, lampOf(p), -2.6 + u * 0.5, 150 * p.k, DAY.light, 0.85, 'multiply', 2)
  lighthouse(ctx, p, { tk: DAY, lit: 1, seed: 9 + (Math.floor(frame / 6) % 3) })
  title(ctx, text, W / 2, 720, 64, DAY.ink, 0.35 + 0.65 * smooth(seg(u, 0, 0.35)), 0.6)
  finish(ctx, { frame, bars: 0, vignette: 0.2, grain: 0.05 })
}
