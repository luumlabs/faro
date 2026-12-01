import { useCallback, useEffect, useRef, useState, type Dispatch, type KeyboardEvent, type PointerEvent } from 'react'
import { spotKey, type Spot } from '../components/explore/hits.ts'
import { EMPTY, type Exploring } from '../components/explore/state.ts'
import type { LensAction, Span } from './lens.ts'

/*
 * Una gráfica de Finanzas y la lente de la página (diseño de Finanzas §2.2, §2.7): lo que ella elige en la gráfica
 * (un día, un tramo) pasa a ser el tiempo de la lente, y la lente manda.
 *
 * - Elegir en la gráfica pone ese tiempo en la lente cuando el gesto acaba (no a cada paso de un arrastre).
 * - Soltarlo en la gráfica (tocarlo otra vez, su aspa, Esc) lo quita de la lente.
 * - Tocar otra cosa de la página hace que la luz de la gráfica lo suelte, pero la lente no: ella está mirando
 *   «Restaurantes en esos días». La gráfica lo sigue enseñando con su propia marca (`holds` es falso), y Esc con el
 *   foco en ella, o tocarlo otra vez, lo suelta.
 * - Acercar a un tramo lo suelta en la luz, pero sigue elegido: la lente lo conserva.
 * - Si el tiempo de la lente cambia en otro sitio (el otro gráfico, una palabra, un aspa), lo que la luz tenía elegido
 *   ya no es la lente: la gráfica empieza de nuevo (`gen` cambia y la capa de la luz se monta otra vez).
 * - Un tramo marcado encima de un día elegido sustituye al día en la lente, aunque la luz siga guardándolo:
 *   `replaced` lo dice, y la gráfica no dibuja ese día al lado del tramo (la lente tiene un solo tiempo).
 */

const same = (a: Span | null, b: Span | null) => a === b || (!!a && !!b && a.kind === b.kind && a.from === b.from && a.to === b.to)

export function useLensLink(o: { lensSpan: Span | null; dispatch: Dispatch<LensAction>; toSpan: (s: Exploring) => Span | null }) {
  const { lensSpan, dispatch } = o
  const toSpan = useRef(o.toSpan)
  toSpan.current = o.toSpan
  const lens = useRef(lensSpan)
  lens.current = lensSpan
  /** El tiempo que puso esta gráfica en la lente. */
  const mine = useRef<Span | null>(null)
  const kit = useRef<Exploring>(EMPTY)
  /** La luz soltó el tramo para acercarse a él: sigue elegido (la lente lo conserva y la gráfica lo marca). */
  const zoomedTo = useRef(false)
  /**
   * Lo que la luz tenía elegido cuando ella marcó un tramo: el tramo lo sustituye en la lente (la lente tiene un
   * solo tiempo), aunque la luz lo siga guardando.
   */
  const stale = useRef(new Set<number>())
  const held = useRef(false)
  /** Los punteros que siguen apretando dentro (un arrastre, dos dedos): mientras tanto, nada pasa a la lente. */
  const down = useRef(new Set<number>())
  /** Cuándo fue lo último que ella hizo dentro de la gráfica y fuera de ella: lo más reciente es la causa. */
  const inside = useRef(-Infinity)
  const outside = useRef(-Infinity)
  const root = useRef<HTMLElement>(null)
  const [gen, setGen] = useState(0)
  const [holds, setHolds] = useState(false)
  const [replaced, setReplaced] = useState(false)

  const restart = useCallback(() => {
    held.current = false
    kit.current = EMPTY
    stale.current.clear()
    setHolds(false)
    setReplaced(false)
    setGen((g) => g + 1)
  }, [])

  const commit = useCallback(() => {
    if (down.current.size > 0) return
    const zoomed = zoomedTo.current
    zoomedTo.current = false
    const all = kit.current
    if (all.range) for (const p of all.picked) stale.current.add(spotKey(p))
    const picked = all.picked.filter((p: Spot) => !stale.current.has(spotKey(p)))
    // Lo que ya no está elegido deja de ser viejo: si vuelve a elegirse, cuenta.
    for (const k of [...stale.current]) if (!all.picked.some((p) => spotKey(p) === k)) stale.current.delete(k)
    setReplaced(stale.current.size > 0)
    const s = picked.length === all.picked.length ? all : { ...all, picked }
    const holding = s.picked.length > 0 || !!s.range
    const wanted = holding ? toSpan.current(s) : null
    const was = held.current
    held.current = holding
    setHolds(holding)
    if (wanted) {
      if (same(wanted, mine.current) && same(wanted, lens.current)) {
        // Lo que la lente ya tenía de esta gráfica, tocado otra vez después de que la luz lo soltara: se suelta.
        if (!was) {
          mine.current = null
          dispatch({ type: 'clear', facet: 'span' })
          restart()
        }
        return
      }
      mine.current = wanted
      if (!same(wanted, lens.current)) dispatch({ type: 'span', span: wanted })
      return
    }
    if (holding || !was || zoomed) return
    // La luz lo soltó. Si fue en la gráfica, la lente también; si fue tocando otra cosa, la lente lo conserva.
    if (mine.current && same(mine.current, lens.current) && inside.current >= outside.current) {
      mine.current = null
      dispatch({ type: 'clear', facet: 'span' })
    }
  }, [dispatch, restart])

  // El tiempo de la lente cambió en otro sitio: lo que la luz tenía elegido ya no es la lente.
  useEffect(() => {
    if (same(lensSpan, mine.current)) return
    mine.current = null
    if (held.current) restart()
  }, [lensSpan, restart])

  // Tocar fuera de la gráfica: la luz suelta lo suyo por eso, y la lente no.
  useEffect(() => {
    const down = (e: Event) => {
      if (!root.current || !(e.target instanceof Node) || !root.current.contains(e.target)) outside.current = performance.now()
    }
    document.addEventListener('pointerdown', down, true)
    return () => document.removeEventListener('pointerdown', down, true)
  }, [])

  const onState = useCallback(
    (s: Exploring) => {
      const before = kit.current
      // Acercar a un tramo lo suelta en la luz en el mismo paso (state.ts): no es dejar de mirarlo.
      if (before.range && !s.range && (before.window?.from !== s.window?.from || before.window?.to !== s.window?.to)) zoomedTo.current = true
      kit.current = s
      commit()
    },
    [commit],
  )

  const touched = () => (inside.current = performance.now())
  const up = (e: PointerEvent) => {
    if (!down.current.delete(e.pointerId)) return
    // El gesto acaba aquí: la luz decide en este mismo evento y la lente lo recoge justo después.
    setTimeout(commit, 0)
  }
  const bind = {
    onPointerDownCapture: (e: PointerEvent) => {
      touched()
      down.current.add(e.pointerId)
    },
    onPointerUpCapture: (e: PointerEvent) => {
      touched()
      up(e)
    },
    onPointerCancelCapture: up,
    onLostPointerCaptureCapture: up,
    onKeyDownCapture: touched,
    onClickCapture: touched,
    // Esc con el foco en la gráfica, cuando la luz ya no tiene nada pero la lente conserva lo suyo: se suelta.
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || held.current || !mine.current || !same(mine.current, lens.current)) return
      e.preventDefault()
      mine.current = null
      dispatch({ type: 'clear', facet: 'span' })
    },
  }
  return { gen, holds, replaced, onState, bind: { ref: root, ...bind } }
}
