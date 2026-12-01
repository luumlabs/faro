/** Calendar dates without a time are local civil dates; timed events use an ISO instant. End is exclusive. */
export interface CalendarSource {
  id: string
  title: string
  color: string
  account: string
  writable: boolean
}

export interface CalendarEvent {
  id: string
  key: string
  occurrence: string
  version: string
  calendarId: string
  title: string
  start: string
  end: string
  allDay: boolean
  timeZone: string
  location: string
  notes: string
  color: string
  recurring: boolean
  editable: boolean
  reminderMinutes: number | null
  /** Apple data is copied into Faro; edits to that copy never write back to Apple. */
  source?: { kind: 'apple'; calendar: string }
  pending?: boolean
}

export type CalendarPermission = 'granted' | 'ask' | 'denied' | 'restricted' | 'writeOnly' | 'unavailable'
export interface CalendarSnapshot {
  permission: CalendarPermission
  calendars: CalendarSource[]
  events: CalendarEvent[]
  defaultCalendarId: string | null
  timeZone: string
  updatedAt: string
  truncated?: boolean
  apple?: { enabled: boolean; permission: CalendarPermission; updatedAt: string | null; failed?: boolean }
}

export interface CalendarDraft {
  title: string
  calendarId: string
  start: string
  end: string
  allDay: boolean
  timeZone: string
  location: string
  notes: string
  reminderMinutes: number | null
  repeat: 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly'
}

export interface CalendarIdentity {
  id: string
  occurrence: string
  version: string
}

export const FARO_CALENDAR_ID = 'faro'
export interface CalendarRecord {
  id: string
  draft: CalendarDraft
  version: string
  revision: number
  deleted: boolean
  exclusions: string[]
  source?: { kind: 'apple'; calendar: string; key: string; version: string }
  modified: boolean
}
export interface CalendarMutation {
  requestId: string
  operation: 'create' | 'update' | 'delete'
  id: string
  occurrence?: string
  version?: string
  draft?: CalendarDraft
}
export interface CalendarChanges {
  storeId: string
  /** A deliberate privacy erase invalidates all cached copies and outboxes for the previous store. */
  erased?: boolean
  /** Exact retired store identities, not a tombstone belonging to an unrelated installation. */
  erasedStoreIds?: string[]
  rewound?: boolean
  records: CalendarRecord[]
  cursor: number
  more: boolean
  apple: NonNullable<CalendarSnapshot['apple']>
}
