import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'

/*
 * Las pocas piezas de Ajustes: una sección (una etiqueta pequeña y sus líneas), una línea, una elección entre
 * palabras, un interruptor, «Quitar» con su confirmación en la misma línea y un texto que se edita donde está.
 * Nada tiene caja: son líneas sobre el papel.
 */

export function Section({ label, children, faint, bare }: { label: string; children: ReactNode; faint?: boolean; bare?: boolean }) {
  const id = useId()
  // `bare`: the page's own title already says it; the name stays for who does not see.
  return (
    <section className={`aj-section${faint ? ' faint' : ''}`} aria-labelledby={bare ? undefined : id} aria-label={bare ? label : undefined}>
      {bare ? null : (
        <h2 id={id} className="aj-label">
          {label}
        </h2>
      )}
      {children}
    </section>
  )
}

/** One entry of the first page: its small drawing, its plain name, how it stands now, and the way in. */
export function Entry({ art, title, state, onClick }: { art: ReactNode; title: string; state?: string; onClick: () => void }) {
  return (
    <button type="button" className="aj-entry" onClick={onClick}>
      <span className="aj-entry-art">{art}</span>
      <span className="aj-entry-what">
        <span>{title}</span>
        {state ? <small>{state}</small> : null}
      </span>
      <Icon name="chevron" size={16} className="aj-chevron" />
    </button>
  )
}

/** Una línea: lo que es, a la izquierda; lo que se puede hacer con ello, a la derecha. */
export function Line({ label, detail, children }: { label: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return (
    <div className="aj-line">
      <div className="aj-line-what">
        <span>{label}</span>
        {detail ? <small>{detail}</small> : null}
      </div>
      {children ? <div className="aj-line-do">{children}</div> : null}
    </div>
  )
}

/** Una línea que lleva más adentro, dentro de la misma hoja. */
export function Go({ label, detail, onClick }: { label: string; detail?: string; onClick: () => void }) {
  return (
    <button type="button" className="aj-line aj-go" onClick={onClick}>
      <span className="aj-line-what">
        <span>{label}</span>
        {detail ? <small>{detail}</small> : null}
      </span>
      <Icon name="chevron" size={16} className="aj-chevron" />
    </button>
  )
}

/** Elegir una entre pocas palabras: «Automático · Español · English». */
export function Words<T extends string>({ label, value, options, onChange, disabled }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div className="aj-words" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} className="aj-word" disabled={disabled} onClick={() => o.value !== value && onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Switch({ label, on, onChange, disabled }: { label: string; on: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className="aj-switch" disabled={disabled} onClick={() => onChange(!on)}>
      <span className="aj-knob" />
    </button>
  )
}

/** Un botón de palabra: «Quitar», «Dar acceso», «Copiar». */
export function Word({ children, onClick, disabled, warn }: { children: ReactNode; onClick: () => void; disabled?: boolean; warn?: boolean }) {
  return (
    <button type="button" className={`aj-do${warn ? ' warn' : ''}`} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  )
}

/** «Quitar» pregunta una vez, en la misma línea, y se arrepiente solo si ella no contesta. */
export function Remove({ onRemove, label = t('ajustes.quitar'), yes = t('ajustes.siQuitar'), busy }: { onRemove: () => void; label?: string; yes?: string; busy?: boolean }) {
  const [asking, setAsking] = useState(false)
  useEffect(() => {
    if (!asking) return
    const back = setTimeout(() => setAsking(false), 8000)
    return () => clearTimeout(back)
  }, [asking])
  if (!asking)
    return (
      <Word onClick={() => setAsking(true)} disabled={busy}>
        {label}
      </Word>
    )
  return (
    <span className="aj-sure">
      <Word
        warn
        disabled={busy}
        onClick={() => {
          setAsking(false)
          onRemove()
        }}
      >
        {yes}
      </Word>
      <Word onClick={() => setAsking(false)}>{t('ajustes.no')}</Word>
    </span>
  )
}

/** Un fallo: la frase del servidor, donde ocurrió. */
export function Fail({ children }: { children?: string }) {
  return children ? (
    <p className="aj-fail" role="alert">
      {children}
    </p>
  ) : null
}

/** Una frase tenue: lo que no hay, o lo que está bien. */
export function Faint({ children }: { children: ReactNode }) {
  return <p className="aj-faint">{children}</p>
}

/** Un texto que se edita donde está y se guarda al salir de él (o con Intro). Lo que se ve después es lo que guardó el servidor. */
export function TextLine({ label, value, placeholder, maxLength, onSave }: { label: string; value: string; placeholder?: string; maxLength?: number; onSave: (v: string) => void }) {
  const [text, setText] = useState(value)
  const [saved, setSaved] = useState(false)
  const editing = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!editing.current) setText(value)
  }, [value])
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <label className="aj-line aj-text">
      <span className="aj-line-what">{label}</span>
      <span className="aj-text-field">
        <input
          value={text}
          placeholder={placeholder}
          maxLength={maxLength}
          spellCheck={false}
          autoComplete="off"
          onFocus={() => (editing.current = true)}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
            // Esc deja el texto como estaba, sin cerrar la hoja.
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setText(value)
              editing.current = false
              e.currentTarget.blur()
            }
          }}
          onBlur={() => {
            const was = editing.current
            editing.current = false
            const next = text.trim()
            if (was && next !== value.trim()) {
              onSave(next)
              setSaved(true)
              clearTimeout(timer.current)
              timer.current = window.setTimeout(() => setSaved(false), 1600)
            } else setText(value)
          }}
        />
        {saved && (
          <span className="aj-saved" role="status" aria-label={t('ajustes.guardado')}>
            <AnswerArt act="saved" size={16} />
          </span>
        )}
      </span>
    </label>
  )
}
