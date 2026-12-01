import AppKit
import EventKit
import CryptoKit
import MacCtlCore

/// The calendar page and the existing Calendar automation tools share the user's macOS event store.
/// No permission prompt is made while rendering a page. Only the explicit `connect` command asks.
@MainActor
enum FaroCalendar {
    private static let store = EKEventStore()
    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static func instant(_ value: String) -> Date? {
        iso.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
    private static func permission() -> String {
        switch EKEventStore.authorizationStatus(for: .event) {
        case .fullAccess: return "granted"
        case .writeOnly: return "writeOnly"
        case .denied: return "denied"
        case .restricted: return "restricted"
        default: return "ask"
        }
    }
    private static func fail(_ code: String) -> MacCtlError { MacCtlError("calendar_" + code, "calendar_" + code) }
    private static func color(_ calendar: EKCalendar) -> String {
        guard let c = NSColor(cgColor: calendar.cgColor)?.usingColorSpace(.deviceRGB) else { return "#6487A6" }
        return String(format: "#%02X%02X%02X", Int(c.redComponent * 255), Int(c.greenComponent * 255), Int(c.blueComponent * 255))
    }
    private static func version(_ e: EKEvent) -> String {
        let fields = [e.calendar.calendarIdentifier, e.title ?? "", iso.string(from: e.startDate), iso.string(from: e.endDate),
                      String(e.isAllDay), e.location ?? "", e.notes ?? "", e.lastModifiedDate.map { iso.string(from: $0) } ?? "",
                      e.timeZone?.identifier ?? "", String(e.hasRecurrenceRules), String(e.isDetached)]
        let rules: [[String: Any]] = (e.recurrenceRules ?? []).map { rule in
            ["calendar": rule.calendarIdentifier, "frequency": rule.frequency.rawValue, "interval": rule.interval,
             "firstDay": rule.firstDayOfTheWeek, "weekDays": (rule.daysOfTheWeek ?? []).map { [$0.dayOfTheWeek.rawValue, $0.weekNumber] },
             "monthDays": rule.daysOfTheMonth ?? [], "yearDays": rule.daysOfTheYear ?? [], "weeks": rule.weeksOfTheYear ?? [],
             "months": rule.monthsOfTheYear ?? [], "positions": rule.setPositions ?? [],
             "endDate": rule.recurrenceEnd?.endDate.map { iso.string(from: $0) } ?? "", "count": rule.recurrenceEnd?.occurrenceCount ?? 0]
        }
        let alarms: [[String: Any]] = (e.alarms ?? []).map { alarm in
            var fields: [String: Any] = ["relative": alarm.relativeOffset, "absolute": alarm.absoluteDate.map { iso.string(from: $0) } ?? "",
                                        "type": alarm.type.rawValue, "proximity": alarm.proximity.rawValue,
                                        "email": alarm.emailAddress ?? "", "sound": alarm.soundName ?? ""]
            if let place = alarm.structuredLocation {
                fields["locationTitle"] = place.title; fields["radius"] = place.radius
                if let geo = place.geoLocation { fields["latitude"] = geo.coordinate.latitude; fields["longitude"] = geo.coordinate.longitude }
            }
            return fields
        }
        let data = (try? JSONSerialization.data(withJSONObject: ["event": fields, "recurrence": rules, "alarms": alarms], options: [.sortedKeys])) ?? Data()
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
    private static func event(_ e: EKEvent, detail: Bool = true) -> JSON {
        let zone = e.timeZone ?? .current
        let id = e.eventIdentifier ?? e.calendarItemIdentifier
        let occurrence = iso.string(from: e.startDate)
        let minutes = e.alarms?.first(where: { $0.absoluteDate == nil && $0.relativeOffset <= 0 }).map { Int(-$0.relativeOffset / 60) }
        return ["id": .string(id), "key": .string(id + "@" + occurrence), "occurrence": .string(occurrence), "version": .string(version(e)),
                "calendarId": .string(e.calendar.calendarIdentifier), "title": .string(e.title ?? ""),
                // All day: Faro's end is the day after the last one (EventKit's endDate is that last day, 23:59:59).
                "start": .string(e.isAllDay ? CalendarDays.civil(e.startDate, zone: zone) : occurrence),
                "end": .string(e.isAllDay ? CalendarDays.exclusiveEnd(start: e.startDate, end: e.endDate, zone: zone) : iso.string(from: e.endDate)),
                "allDay": .bool(e.isAllDay), "timeZone": .string(zone.identifier), "location": .string(e.location ?? ""), "notes": .string(detail ? e.notes ?? "" : ""),
                "color": .string(color(e.calendar)), "recurring": .bool(e.hasRecurrenceRules || e.isDetached),
                "editable": .bool(e.calendar.allowsContentModifications), "reminderMinutes": .from(minutes)]
    }
    private static func snapshot(_ payload: [String: Any]) throws -> JSON {
        let access = permission()
        var calendars: [JSON] = [], events: [JSON] = []
        var defaultId: String? = nil
        var truncated = false
        if access == "granted" {
            guard let a = payload["from"] as? String, let b = payload["to"] as? String,
                  let from = instant(a), let to = instant(b), to > from, to.timeIntervalSince(from) <= 94 * 86400 else { throw fail("invalid_range") }
            store.reset()
            calendars = store.calendars(for: .event).map { c in
                ["id": .string(c.calendarIdentifier), "title": .string(c.title), "color": .string(color(c)),
                 "account": .string(c.source.title), "writable": .bool(c.allowsContentModifications)]
            }
            defaultId = store.defaultCalendarForNewEvents?.calendarIdentifier
            let found = store.events(matching: store.predicateForEvents(withStart: from, end: to, calendars: nil)).sorted { $0.startDate < $1.startDate }
            truncated = found.count > 5000
            events = found.prefix(5000).map { event($0, detail: payload["includeNotes"] as? Bool == true) }
        }
        return ["permission": .string(access), "calendars": .array(calendars), "events": .array(events),
                "defaultCalendarId": .from(defaultId), "timeZone": .string(TimeZone.current.identifier),
                "updatedAt": .string(iso.string(from: Date())), "truncated": .bool(truncated)]
    }
    private static func date(_ value: String, allDay: Bool, zone: TimeZone) throws -> Date {
        if !allDay, let date = instant(value) { return date }
        if allDay, let date = CalendarDays.day(value, zone: zone) { return date }
        throw fail("invalid_date")
    }
    private static func apply(_ data: [String: Any], to e: EKEvent, creating: Bool) throws {
        guard let title = data["title"] as? String, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, title.count <= 240,
              let cid = data["calendarId"] as? String, let calendar = store.calendar(withIdentifier: cid), calendar.allowsContentModifications,
              let zoneName = data["timeZone"] as? String, let zone = TimeZone(identifier: zoneName),
              let allDay = data["allDay"] as? Bool, let start = data["start"] as? String, let end = data["end"] as? String else { throw fail("invalid_event") }
        // An all-day event floats: its days are the Mac's, whatever zone the draft names (EventKit drops the zone).
        let days = allDay ? TimeZone.current : zone
        let a = try date(start, allDay: allDay, zone: days), b = try date(end, allDay: allDay, zone: days)
        guard b > a, b.timeIntervalSince(a) <= 367 * 86400 else { throw fail("invalid_date") }
        let location = data["location"] as? String ?? "", notes = data["notes"] as? String ?? ""
        guard location.count <= 1000, notes.count <= 8000 else { throw fail("invalid_event") }
        e.title = title.trimmingCharacters(in: .whitespacesAndNewlines); e.calendar = calendar
        // Faro's end is exclusive; EventKit's all-day endDate is the last day itself.
        e.isAllDay = allDay; e.timeZone = allDay ? nil : zone
        e.startDate = a; e.endDate = allDay ? CalendarDays.lastDay(exclusiveEnd: b, zone: days) : b
        e.location = location; e.notes = notes
        let minutes = data["reminderMinutes"] as? Int
        if let minutes, minutes < 0 || minutes > 10080 { throw fail("invalid_event") }
        let previous = e.alarms?.first(where: { $0.absoluteDate == nil && $0.relativeOffset <= 0 }).map { Int(-$0.relativeOffset / 60) }
        // Editing a title must not discard additional or absolute alarms the person set in Calendar.
        if creating || minutes != previous { e.alarms = minutes.map { [EKAlarm(relativeOffset: -Double($0) * 60)] } }
        if creating {
            let frequencies: [String: EKRecurrenceFrequency] = ["daily": .daily, "weekly": .weekly, "monthly": .monthly, "yearly": .yearly]
            if let repeatName = data["repeat"] as? String, let frequency = frequencies[repeatName] {
                e.recurrenceRules = [EKRecurrenceRule(recurrenceWith: frequency, interval: 1, end: nil)]
            }
        }
    }
    /// Resolve the displayed occurrence, rather than accidentally editing the first event of a repeated series.
    private static func find(_ payload: [String: Any]) throws -> EKEvent {
        guard let id = payload["id"] as? String, let occurrence = payload["occurrence"] as? String,
              let at = instant(occurrence) else { throw fail("invalid_event") }
        let predicate = store.predicateForEvents(withStart: at.addingTimeInterval(-1), end: at.addingTimeInterval(1), calendars: nil)
        guard let e = store.events(matching: predicate).first(where: { ($0.eventIdentifier == id || $0.calendarItemIdentifier == id) && abs($0.startDate.timeIntervalSince(at)) < 1 }) else { throw fail("not_found") }
        return e
    }
    private static func existing(_ payload: [String: Any]) throws -> EKEvent {
        let e = try find(payload)
        guard let expected = payload["version"] as? String else { throw fail("invalid_event") }
        guard e.calendar.allowsContentModifications else { throw fail("read_only") }
        guard version(e) == expected else { throw fail("conflict") }
        return e
    }
    static func run(_ args: ParsedArgs) async throws -> JSON {
        let text = try args.requireNonEmpty("payload")
        guard text.utf8.count <= 64000, let data = text.data(using: .utf8),
              let payload = try JSONSerialization.jsonObject(with: data) as? [String: Any], let op = payload["op"] as? String else { throw fail("invalid_event") }
        if op == "connect" {
            if permission() == "ask" || permission() == "writeOnly" { _ = try await store.requestFullAccessToEvents(); store.reset() }
            return ["permission": .string(permission())]
        }
        if op == "snapshot" { return try snapshot(payload) }
        guard permission() == "granted" else { throw fail("permission") }
        store.reset()
        if op == "get" { return event(try find(payload)) }
        if op == "create" {
            let e = EKEvent(eventStore: store); try apply(payload, to: e, creating: true)
            try store.save(e, span: .thisEvent, commit: true)
            return event(e)
        }
        if op == "update" {
            let e = try existing(payload); try apply(payload, to: e, creating: false)
            try store.save(e, span: .thisEvent, commit: true)
            return event(e)
        }
        if op == "delete" { let e = try existing(payload); try store.remove(e, span: .thisEvent, commit: true); return ["ok": true] }
        throw fail("invalid_event")
    }
}
