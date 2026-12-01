/*
 * The old interface kept a local replica of the calendar on the phone. The new one reads «Hoy» from the server
 * (GET /api/today), so there is nothing local to prepare when pairing or to erase when unpairing; platform.ts still
 * calls these two at those moments.
 */
export async function prepareCalendarPairing(_storeId?: string): Promise<void> {}
export async function forgetCalendar(): Promise<void> {}
