import type { LocalNotificationSchema, LocalNotificationsPlugin } from '@capacitor/local-notifications'
import { androidAskActions, type NoticeAsk, type Safe } from './rules.ts'

const group = 'faro-current-question'
let pending = Promise.resolve()

/** Android copies these actions into each immediate notification. The plugin persists group names and labels. */
export function postAndroidNotice(plugin: LocalNotificationsPlugin, notification: LocalNotificationSchema, ask: NoticeAsk | undefined, safe: Safe): Promise<void> {
  // Capacitor otherwise opens Android’s exact-alarm settings even for an immediate notice.
  const immediate = { ...notification, isExactNotification: false }
  const actions = ask ? androidAskActions(ask, safe) : []
  if (!actions.length) return plugin.schedule({ notifications: [immediate] }).then(() => undefined)
  const post = pending.then(async () => {
    try {
      await plugin.registerActionTypes({ types: [{ id: group, actions }] })
      await plugin.schedule({ notifications: [{ ...immediate, actionTypeId: group }] })
    } finally {
      await plugin.registerActionTypes({ types: [{ id: group, actions: [] }] }).catch(() => undefined)
    }
  })
  pending = post.catch(() => undefined)
  return post
}
