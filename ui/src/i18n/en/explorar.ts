// Exploring a chart with the lighthouse's light (ui/src/explore and components/explore): shared by the chat and Money.
export default {
  // A chart is one tab stop; this is what the screen reader says on reaching it.
  grafica: 'A chart you can explore',
  comoRecorrer: 'Arrows to move, Enter to pick, Shift and arrows for a stretch, Esc to let go.',
  comoAcercar: 'Plus and minus to zoom in and out, 0 to see all of it.',
  elegido: 'Picked: {label}',
  nadaElegido: 'Nothing picked',
  tramo: 'From {from} to {to}',
  // The drawn controls: the word is their name, never shown on its own.
  acercar: 'Zoom in on this stretch',
  verTodo: 'Show everything',
  dejarDeMirar: 'Stop looking at {what}',
}
