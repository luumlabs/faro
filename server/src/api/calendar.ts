import type { App } from '../app.ts'
import { internalCalendar } from '../services/internal-calendar.ts'
import type { Principal } from './auth.ts'
import { macOnly } from './proof.ts'

/** The same local/paired authentication and origin protection as the rest of the person's Faro interface. */
export function calendarRoutes(app: App) {
  const calendar = internalCalendar(app)
  return [
    // A new source of what Faro reads about her, and macOS asks at the Mac: switched on there. Off from anywhere.
    { method: 'POST', path: '/api/calendar/connect', handler: ({ who }: { who: Principal }) => { macOnly(who); return calendar.connect() } },
    { method: 'POST', path: '/api/calendar/disconnect', handler: () => calendar.disconnect() },
    { method: 'GET', path: '/api/calendar/state', handler: ({ query }: { query: URLSearchParams }) => calendar.changes(query.get('after') ?? 0) },
  ]
}
