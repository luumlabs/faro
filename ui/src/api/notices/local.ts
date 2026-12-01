import type { LocalNotificationsPlugin } from '@capacitor/local-notifications'

/**
 * iOS's local notifications (Capacitor's plugin), loaded the first time the iPhone needs them. Handed over inside an
 * object, never on its own: a Capacitor plugin answers every property, `then` too, so a promise resolved with the
 * plugin takes it for another promise and waits forever on a native `then()` that does not exist. Tested in
 * ui/test/avisos-permiso.test.ts.
 */
export const localNotifications = (): Promise<{ ln: LocalNotificationsPlugin }> => import('@capacitor/local-notifications').then((m) => ({ ln: m.LocalNotifications }))
