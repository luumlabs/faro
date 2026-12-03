import { ControlArt } from '../../art/ControlArt.tsx'
import { t } from '../../i18n/index.ts'
import { openFromButton } from './Large.tsx'

/*
 * The drawn controls of a chart, beside its title (diseno-visuales.md §1.2): the ledger opens its numbers, the open
 * window sees it large, and, seen large, the two crossed strokes put it away. No word is ever shown on its own: the
 * word is the button's name and, on the Mac, its tooltip. On the Mac they come up when the cursor nears the chart or
 * the focus reaches them, like the drawings under an answer; on a finger they are always there, a little quieter,
 * each with 44 points to touch (styles/plot-light.css).
 */

export function Controls({ numbers, onLarge, onClose }: { numbers?: { open: boolean; id?: string; onToggle: () => void }; onLarge?: () => void; onClose?: () => void }) {
  if (!numbers && !onLarge && !onClose) return null
  const ledger = numbers?.open ? t('chat.ocultarLosNumeros') : t('chat.verLosNumeros')
  // Seen large (where there is a way out) they are drawn at 24 points, like the deck's: the corner of a whole window is far.
  const size = onClose ? 'ex-24' : undefined
  return (
    <span className="pl-controls">
      {numbers && (
        <button type="button" className="pl-ctl" aria-expanded={numbers.open} aria-controls={numbers.id} aria-label={ledger} title={ledger} onClick={numbers.onToggle}>
          <ControlArt name="numbers" className={size} />
        </button>
      )}
      {onLarge && (
        <button type="button" className="pl-ctl" aria-haspopup="dialog" aria-label={t('chat.verGrande')} title={t('chat.verGrande')} onClick={openFromButton(onLarge)}>
          <ControlArt name="large" />
        </button>
      )}
      {onClose && (
        // Seen large: the only way out besides Esc, and where the focus goes when it opens.
        <button type="button" className="pl-ctl pl-large-close" aria-label={t('chat.cerrar')} title={t('chat.cerrar')} onClick={onClose}>
          <ControlArt name="close" className={size} />
        </button>
      )}
    </span>
  )
}
