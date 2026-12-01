/*
 * El QR, dibujado con tinta: de la matriz de módulos (la da el paquete `qrcode`) a un solo trazo SVG, una tira por
 * cada racha horizontal de módulos oscuros. Así se pinta con `currentColor`, sin lienzo, sin imagen y sin HTML crudo.
 * `data` va por filas: el módulo (fila, columna) es `data[fila * size + columna]`.
 */
export function qrPath(size: number, data: ArrayLike<number>): string {
  let d = ''
  for (let row = 0; row < size; row++) {
    let start = -1
    for (let col = 0; col <= size; col++) {
      const dark = col < size && !!data[row * size + col]
      if (dark && start < 0) start = col
      if (!dark && start >= 0) {
        d += `M${start} ${row}h${col - start}v1h${start - col}z`
        start = -1
      }
    }
  }
  return d
}
