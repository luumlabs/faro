import { timeZone } from '../util.ts'

interface Dated { epoch: number; iso: string }
interface LocalInstant { iso: string; local: string; utcOffset: string }

/** Accept only instants with an explicit offset. Missing/invalid dates never become "now". */
function instant(value: unknown): Dated | undefined {
  if (typeof value !== 'string') return
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!m) return
  const [y, month, day, hour, minute, second] = m.slice(1).map(Number) as [number, number, number, number, number, number]
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]! || hour > 23 || minute > 59 || second > 59) return
  const epoch = Date.parse(value)
  if (!Number.isFinite(epoch)) return
  return { epoch, iso: new Date(epoch).toISOString() }
}

/** Derived metadata only: never changes the original accounts, connection dates or synchronization state. */
export function financeFreshness(
  accounts: readonly { balanceAt?: unknown }[],
  connections: readonly { syncedAt?: unknown }[],
  zone: string = timeZone(),
) {
  const options: Intl.DateTimeFormatOptions = { timeZone: zone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }
  let format: Intl.DateTimeFormat, fallback = false
  try { format = new Intl.DateTimeFormat('en-CA', options) }
  catch { format = new Intl.DateTimeFormat('en-CA', { ...options, timeZone: 'UTC' }); fallback = true }
  const local = (date: Dated): LocalInstant => {
    const p = Object.fromEntries(format.formatToParts(date.epoch).map(part => [part.type, part.value]))
    return { iso: date.iso, local: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`, utcOffset: p.timeZoneName!.replace(/^GMT/, 'UTC') }
  }
  const summarize = (values: unknown[], minutes: boolean) => {
    const valid: Dated[] = []
    let missingCount = 0, invalidCount = 0
    for (const value of values) {
      if (value == null || (typeof value === 'string' && !value.trim())) { missingCount++; continue }
      const parsed = instant(value)
      if (parsed) valid.push(parsed)
      else invalidCount++
    }
    valid.sort((a,b) => a.epoch - b.epoch)
    const buckets = new Map<string, { localMinute: string; utcOffset: string; count: number }>()
    if (minutes) for (const date of valid) {
      const stamp = local(date), minute = stamp.local.slice(0,16), key = `${minute}|${stamp.utcOffset}`
      const bucket = buckets.get(key) ?? { localMinute: minute, utcOffset: stamp.utcOffset, count: 0 }
      bucket.count++
      buckets.set(key,bucket)
    }
    return {
      totalCount: values.length, knownCount: valid.length, missingCount, invalidCount,
      oldest: valid.length ? local(valid[0]!) : null,
      newest: valid.length ? local(valid[valid.length - 1]!) : null,
      ...(minutes ? { countsByLocalMinute: [...buckets.values()] } : {}),
    }
  }
  return {
    timeZone: format.resolvedOptions().timeZone,
    timeZoneSource: 'ownerMac',
    timeZoneFallback: fallback,
    connectionSync: summarize(connections.map(c => c.syncedAt), false),
    accountBalances: summarize(accounts.map(a => a.balanceAt), true),
    note: 'Horas locales ya calculadas en timeZone: úsalas sin volver a convertirlas ni redondear minutos. connectionSync es cuándo Faro leyó la conexión; accountBalances es cuándo el banco fechó los saldos. No son la misma fecha. oldest/newest ordenan instantes reales; missingCount/invalidCount son fechas desconocidas, no actuales. Una fecha de conexión no garantiza saldos recientes. Si hay varias conexiones, informa el rango de sincronización cuando sus fechas difieran.',
  }
}
