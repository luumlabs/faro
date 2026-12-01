// Articles in the chat: the cards she picks, the tray, the reader and what she points to (chat/Links.tsx,
// chat/Reader.tsx, chat/Tray.tsx, chat/RefChips.tsx). "today" and "yesterday" are fmt.hoy and fmt.ayer; copy and share,
// chat.copiar and chat.compartir.
export default {
  articulos: 'Articles',

  // The card.
  min: '{n} min',
  por: 'By {name}',
  seAbreFuera: 'Opens in the browser',
  elegir: 'Pick “{title}”',
  quitarDeLoElegido: 'Unpick “{title}”',
  leer: 'Read',
  leerAqui: 'Read here',
  leerAquiMin: 'Read here · {n} min',
  abrirFuera: 'Open outside',
  puntosClave: 'Key points',
  productos: 'Products',
  masEnlaces: 'More links',
  sinVistaPrevia: 'No preview',

  // Picking several, and the tray.
  elegidos: { one: '{n:num} article', other: '{n:num} articles' },
  elegidosVivo: { one: 'One article picked', other: '{n:num} articles picked' },
  hastaN: 'You can pick up to {n}.',
  loElegido: 'Picked',
  loSeleccionado: 'Selected',
  preguntar: 'Ask',
  preguntarSobreEsto: 'Ask about this',
  preguntarSobreEste: 'Ask about this one',
  comparar: 'Compare',
  resumir: 'Summarize',
  dejarDeElegir: 'Clear',
  // What is sent as her message when she taps Compare or Summarize.
  comparaEstos: 'Compare these articles.',
  resumeEste: 'Summarize it.',
  resumeEstos: 'Summarize them.',

  // The reader.
  lector: 'Reader',
  cerrarLector: 'Close the reader',
  abrirEnLaWeb: 'Open on the web',
  abrirEnNavegador: 'Open in browser',
  copiarEnlace: 'Copy link',
  letra: 'Text size',
  letraMayor: 'Larger text',
  letraMenor: 'Smaller text',
  letraAl: 'Text at {n}%',
  enEstaPagina: 'On this page',
  quedan: '{n} min left',
  citaDeFaro: 'The sentence Faro quoted',
  verlaEnElTexto: 'See it in the text',
  loQueDiceFaro: 'What Faro says',
  trayendo: 'Fetching the article…',
  noPudeTraerlo: 'I couldn’t fetch the article right now.',

  // What she points to: in the field, in her bubble and in the sources.
  senalado: 'What you pointed to',
  quitarSenalado: 'Remove “{what}”',
  deLaRespuesta: 'From Faro’s answer',
  fuenteN: 'Source {n}: {site}',
}
