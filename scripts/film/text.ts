// Los rótulos del corto, como datos: el mismo corte en los dos idiomas (render.ts --lang en | es).
import type { CapId } from './timing.ts'

export type Lang = 'en' | 'es'

export interface Words {
  /** La noche. */
  night: string
  /** El haz. */
  light: string
  /** El amanecer: lo mismo que dice la Bitácora de la app cuando no hay nada que te espere. */
  calm: string
  /** El faro llega a la app. */
  home: string
  /** Los momentos de la app. */
  beats: Record<CapId, string>
  /** El cierre: la línea bajo el nombre y dónde vive. */
  line: string
  where: string
  /** La tarjeta del corte corto (render.ts --cut … --title-card): lo primero que se ve del recorrido del README. */
  tour: string
  /** Los tres botones dibujados de la cabecera del README (render.ts --buttons). */
  buttons: { mac: string; iphone: string; film: string }
  /** La imagen para compartir el repositorio (render.ts --social): una línea bajo el nombre y dónde vive. */
  social: { line: string; where: string }
  /** El pequeño momento pintado de la Mac (mac): lo que dice la píldora de Faro (native/macctl OverlayText.swift
   *  pillTitle y pillStop) y la cabecera de la hoja de cálculo que rellena, sin marca de nadie. */
  mac: { pill: string; stop: string; sheet: string; cols: [string, string, string] }
}

export const WORDS: Record<Lang, Words> = {
  en: {
    night: 'Too much to keep afloat.',
    light: 'A light that works for you.',
    calm: 'All calm.',
    home: 'This is Faro. It lives on your Mac.',
    beats: {
      dia: 'It knows what your day holds.',
      vivo: 'It browses for you, and you can watch.',
      articulos: 'What it finds, you read right here.',
      laminas: 'When slides say it better, you choose on them.',
      mac: "It uses your Mac's apps. Esc stops it.",
      prueba: 'And it shows you, step by step, how it went.',
      cuentas: 'It keeps an eye on your money.',
      lampara: 'One lamp tells you what your model has left.',
      sugiere: 'It suggests a specialist when one would help.',
      recuerda: 'It remembers what matters to you.',
      bolsillo: 'On your Mac. In your pocket.',
      archivos: 'It brings you anything from your Mac.',
      pagar: 'It pays only with your yes.',
      encargo: 'Your yes can wait for the right price.',
      significado: 'It searches your memories by meaning, on your Mac.',
      cofre: 'And your secrets stay yours.',
    },
    line: 'A quiet light for everything you carry.',
    where: 'Mac · iPhone · iPad',
    tour: 'Faro, in a minute',
    buttons: { mac: 'Download for Mac', iphone: 'iPhone & iPad', film: 'Watch the film' },
    social: { line: 'Hand it an errand. It does it on your Mac.', where: 'Mac · iPhone · iPad · open source' },
    mac: { pill: 'Faro is using your Mac · Esc to stop', stop: 'Stop', sheet: 'Expenses 2026 · October', cols: ['Date', 'Supplier', 'Amount'] },
  },
  es: {
    night: 'Demasiado que mantener a flote.',
    light: 'Una luz que trabaja por ti.',
    calm: 'Todo en calma.',
    home: 'Esto es Faro. Vive en tu Mac.',
    beats: {
      dia: 'Sabe lo que trae tu día.',
      vivo: 'Navega por ti, y puedes mirar.',
      articulos: 'Lo que encuentra lo lees aquí mismo.',
      laminas: 'Si se entiende mejor en láminas, eliges ahí mismo.',
      mac: 'Usa las apps de tu Mac. Esc lo para.',
      prueba: 'Y te enseña, paso a paso, cómo quedó.',
      cuentas: 'Lleva tus cuentas al día.',
      lampara: 'Una lámpara te dice cuánto le queda a tu modelo.',
      sugiere: 'Te propone un especialista cuando hace falta.',
      recuerda: 'Recuerda lo que te importa.',
      bolsillo: 'En tu Mac. En tu bolsillo.',
      archivos: 'Te trae lo que tengas en tu Mac.',
      pagar: 'Solo paga con tu sí.',
      encargo: 'Tu sí puede esperar al precio justo.',
      significado: 'Busca en tus recuerdos por su sentido, en tu Mac.',
      cofre: 'Y tus secretos siguen siendo tuyos.',
    },
    line: 'Una luz tranquila para todo lo que llevas.',
    where: 'Mac · iPhone · iPad',
    tour: 'Faro, en un minuto',
    buttons: { mac: 'Descargar para Mac', iphone: 'iPhone y iPad', film: 'Ver el corto' },
    social: { line: 'Dale un encargo. Lo hace en tu Mac.', where: 'Mac · iPhone · iPad · código abierto' },
    mac: { pill: 'Faro está usando tu Mac · Esc para parar', stop: 'Parar', sheet: 'Gastos 2026 · Octubre', cols: ['Fecha', 'Proveedor', 'Importe'] },
  },
}
