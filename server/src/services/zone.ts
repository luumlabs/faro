import { readlinkSync } from 'node:fs'
import type { Db } from '../db.ts'
import { bus } from '../bus.ts'
import { nextRun, type Tasks } from './basics.ts'
import { log } from '../util.ts'

/*
 * Following the Mac's time zone. Node reads the zone once, at startup: a Mac that travels (or whose zone she changes)
 * would keep her quiet hours, her wake digest, the «today» boundaries and her daily routines in the old zone until the
 * server restarted, and each daily routine would keep the instant it had computed in it. This looks at the zone the
 * system names (macOS: the /etc/localtime link), and on a change tells Node (assigning process.env.TZ makes it
 * re-detect) and moves every daily routine to its hour in the new zone.
 */

/** The IANA name the system's zone link points at (…/zoneinfo/Europe/Madrid), or null when it cannot be read. */
export function systemZone(read: () => string = () => readlinkSync('/etc/localtime')): string | null {
  try {
    const name = /zoneinfo[^/]*\/(.+)$/.exec(read())?.[1]
    if (!name) return null
    new Intl.DateTimeFormat('en', { timeZone: name })
    return name
  } catch {
    return null
  }
}

/** The zone the routines were last placed in, kept across restarts: a Mac that changed zone while Faro was closed. */
const ZONE_SETTING = 'system.zone'

let known: string | null | undefined

/** Forgets what was seen (tests). */
export function resetZone() {
  known = undefined
}

/**
 * Looks at the system's zone; on a change, applies it. The first look of a run compares it with the zone kept from the
 * last run (a Mac shut down in one zone and started in another): the daily routines waiting at the old zone's
 * instants move too. With nothing kept (the first start ever) it only remembers it. Returns the new zone when it
 * changed.
 */
export function followZone(db: Db, tasks: Tasks, read?: () => string): string | null {
  const zone = systemZone(read)
  if (!zone) return null
  const from = known === undefined ? db.setting<string | null>(ZONE_SETTING, null) : known
  known = zone
  if (from === zone) return null
  db.setSetting(ZONE_SETTING, zone)
  if (!from) return null
  db.setSetting('rhythm.zoneChangedAt', new Date().toISOString())
  process.env.TZ = zone
  log.info(`time zone changed: ${from} → ${zone}`)
  const at = new Date()
  let moved = 0
  for (const task of tasks.list()) {
    // Only a routine still waiting: one that is due keeps its moment.
    if (!task.enabled || task.schedule.type !== 'daily' || !task.nextRunAt || Date.parse(task.nextRunAt) <= at.getTime()) continue
    const next = nextRun(task.schedule, at)
    if (!next) continue
    db.update('tasks', task.id, { next_run_at: next.toISOString() })
    moved++
  }
  if (moved) bus.publish({ type: 'task.updated' })
  return zone
}
