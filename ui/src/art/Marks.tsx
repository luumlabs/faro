import type { ReactNode } from 'react'
import type { MarkRef } from './marks.ts'
import { strokesOf } from './brands.ts'
import { PAINT } from './marks-data.ts'
import '../styles/marks.css'

/*
 * Un dibujo pequeño al lado de un nombre: el servicio de una conexión o de un modelo, el sello de lo que no tiene
 * dibujo propio, el emblema de un agente. De la misma mano que el faro —tinta con pulso sobre una aguada—, y
 * callado: las palabras de al lado ya dicen qué es, así que el dibujo no se lee en voz alta, no se toca y no se mueve.
 *
 * No lleva filtros: el temblor está ya en el trazado (marks-data.ts). Un renglón cuesta un `<svg>` con unos
 * cuantos `<path>`.
 */
export function Mark({ mark, className }: { mark: MarkRef; className?: string }) {
  return (
    <span className={className ? `mk ${className}` : 'mk'} aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">
        {strokesOf(mark).map((s, i) => (
          <path key={i} d={s.d} fill={s.fill ? PAINT[s.fill] : 'none'} fillOpacity={s.fill ? s.fillOpacity : undefined} stroke={s.stroke ? PAINT[s.stroke] : undefined} strokeOpacity={s.stroke ? s.strokeOpacity : undefined} strokeWidth={s.stroke ? s.width : undefined} />
        ))}
      </svg>
    </span>
  )
}

/**
 * Un nombre con su dibujo colgado a la izquierda, para una línea de Ajustes (el nombre arriba, su detalle debajo):
 * el dibujo queda a la altura del nombre y los dos renglones empiezan en el mismo sitio (styles/marks.css).
 */
export function Named({ mark, children }: { mark: MarkRef; children: ReactNode }) {
  return (
    <>
      <Mark mark={mark} className="mk-hang" />
      {children}
    </>
  )
}
