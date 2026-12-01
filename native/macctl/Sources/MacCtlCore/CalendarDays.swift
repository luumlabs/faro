import Foundation

/// All-day events between Faro and EventKit. Faro's end is exclusive: a one-day event on 13 Nov ends "2026-11-14".
/// EventKit's is the last day itself: its endDate reads back as 23:59:59 of that day, and an endDate set to midnight
/// of a day makes that day the last one. All-day events float: their days are counted in the Mac's own zone.
public enum CalendarDays {
    private static func calendar(_ zone: TimeZone) -> Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = zone
        return c
    }

    private static func formatter(_ zone: TimeZone) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = calendar(zone)
        f.timeZone = zone
        f.dateFormat = "yyyy-MM-dd"
        f.isLenient = false
        return f
    }

    /// "2026-11-13" for any instant of that day in `zone`.
    public static func civil(_ date: Date, zone: TimeZone) -> String {
        formatter(zone).string(from: date)
    }

    /// The start of the day "2026-11-13" in `zone`; nil for anything that is not exactly such a day.
    public static func day(_ value: String, zone: TimeZone) -> Date? {
        let f = formatter(zone)
        guard let date = f.date(from: value), f.string(from: date) == value else { return nil }
        return calendar(zone).startOfDay(for: date)
    }

    /// Faro's exclusive end for an all-day event EventKit holds from `start` to `end`: the day after its last one,
    /// whether EventKit gives that last day as 23:59:59 or as the next midnight, and never before the day after
    /// its first one.
    public static func exclusiveEnd(start: Date, end: Date, zone: TimeZone) -> String {
        let c = calendar(zone)
        let first = c.startOfDay(for: start)
        let last = c.startOfDay(for: max(start, end.addingTimeInterval(-1)))
        return civil(c.date(byAdding: .day, value: 1, to: max(first, last)) ?? last, zone: zone)
    }

    /// What EventKit is given as the endDate of an all-day event whose exclusive end (Faro's) is `exclusiveEnd`:
    /// the start of its last day.
    public static func lastDay(exclusiveEnd: Date, zone: TimeZone) -> Date {
        let c = calendar(zone)
        return c.date(byAdding: .day, value: -1, to: c.startOfDay(for: exclusiveEnd)) ?? exclusiveEnd
    }
}
