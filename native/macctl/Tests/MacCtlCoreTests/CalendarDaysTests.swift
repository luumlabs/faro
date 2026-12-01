import EventKit
import XCTest
@testable import MacCtlCore

final class CalendarDaysTests: XCTestCase {
    private let madrid = TimeZone(identifier: "Europe/Madrid")!

    private func at(_ text: String, _ zone: TimeZone) -> Date {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return f.date(from: text)!
    }

    func testAOneDayEventEndsTheDayAfter() {
        // EventKit gives the last day as 23:59:59 of it.
        XCTAssertEqual(CalendarDays.exclusiveEnd(start: at("2026-11-13 00:00:00", madrid), end: at("2026-11-13 23:59:59", madrid), zone: madrid), "2026-11-14")
        // A trip from the 20th to the 22nd, both included.
        XCTAssertEqual(CalendarDays.exclusiveEnd(start: at("2026-11-20 00:00:00", madrid), end: at("2026-11-22 23:59:59", madrid), zone: madrid), "2026-11-23")
    }

    func testAnEndAtTheNextMidnightOrNoEndAtAllIsStillRight() {
        XCTAssertEqual(CalendarDays.exclusiveEnd(start: at("2026-11-13 00:00:00", madrid), end: at("2026-11-14 00:00:00", madrid), zone: madrid), "2026-11-14")
        XCTAssertEqual(CalendarDays.exclusiveEnd(start: at("2026-11-13 00:00:00", madrid), end: at("2026-11-13 00:00:00", madrid), zone: madrid), "2026-11-14")
    }

    func testDaysAcrossAChangeOfTime() {
        // Madrid goes back an hour on 25 Oct 2026: that day is 25 hours long.
        XCTAssertEqual(CalendarDays.exclusiveEnd(start: at("2026-10-25 00:00:00", madrid), end: at("2026-10-25 23:59:59", madrid), zone: madrid), "2026-10-26")
        let start = CalendarDays.day("2026-10-26", zone: madrid)!
        XCTAssertEqual(CalendarDays.lastDay(exclusiveEnd: start, zone: madrid), at("2026-10-25 00:00:00", madrid))
    }

    func testOnlyExactDaysParse() {
        XCTAssertEqual(CalendarDays.day("2026-11-13", zone: madrid), at("2026-11-13 00:00:00", madrid))
        XCTAssertNil(CalendarDays.day("2026-02-30", zone: madrid))
        XCTAssertNil(CalendarDays.day("2026-11-13T00:00:00Z", zone: madrid))
    }

    /// The real EventKit, in memory: no access is asked and nothing is saved.
    func testEventKitRoundTripKeepsTheDays() {
        let zone = TimeZone.current
        let store = EKEventStore()
        for (start, end, last) in [("2026-11-13", "2026-11-14", "2026-11-13"), ("2026-11-20", "2026-11-23", "2026-11-22")] {
            let e = EKEvent(eventStore: store)
            e.isAllDay = true
            e.timeZone = nil
            e.startDate = CalendarDays.day(start, zone: zone)!
            e.endDate = CalendarDays.lastDay(exclusiveEnd: CalendarDays.day(end, zone: zone)!, zone: zone)
            XCTAssertEqual(CalendarDays.civil(e.startDate, zone: zone), start)
            // EventKit holds the last day itself: given the exclusive end, it would keep one day more.
            XCTAssertEqual(CalendarDays.civil(e.endDate, zone: zone), last)
            XCTAssertEqual(CalendarDays.exclusiveEnd(start: e.startDate, end: e.endDate, zone: zone), end, "\(start)…\(end)")
        }
    }
}
