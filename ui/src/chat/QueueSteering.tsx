import { useState } from 'react'
import { steerQueuedMessage, type Message } from '../api/store.ts'
import { t } from '../i18n/index.ts'

/** Keep the action identifiable when several queued messages are visible in a screen reader. */
export function queuedActionLabel(action: string, message: Message) {
  const text = Array.from(message.content.trim().replace(/\s+/g, ' '))
  const excerpt = text.length ? text.slice(0, 60).join('') + (text.length > 60 ? '…' : '') : t('chat.mensajeNumero', { n: message.seq })
  return t('chat.accionSobreMensaje', { action, excerpt })
}

/** The same stored message and receipt are shown in the chat and the Mac quick panel. */
export function QueueSteering({ message, disabled = false, onBusy }: { message: Message; disabled?: boolean; onBusy?: (busy: boolean) => void }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (message.steering === 'incorporated') return <span role="status">{t('chat.colaIncorporada')}</span>
  if (!message.queued || message.failed) return null
  if (message.steering === 'requested') return <span role="status">{t('chat.colaSolicitada')}</span>
  if (message.steering === 'too_late') return <span role="status">{t('chat.colaTurnoTerminado')}</span>
  if (message.steering !== 'available') return null

  const promote = async () => {
    setBusy(true)
    onBusy?.(true)
    setFailed(false)
    try {
      await steerQueuedMessage(message.conversationId, message.id)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
      onBusy?.(false)
    }
  }
  return <>
    <button type="button" className="link queue-action" aria-label={queuedActionLabel(t('chat.leerAhora'), message)} disabled={disabled || busy} onClick={() => void promote()}>{t('chat.leerAhora')}</button>
    {failed && <span role="alert">{t('chat.colaSinConfirmar')}</span>}
  </>
}
