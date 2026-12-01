import UserNotifications
import XCTest
@testable import App

final class ScheduleTests: XCTestCase {
    func testEditsReplacePendingReminderAndCancellationLeavesOtherRequestsAlone() async throws {
        #if !targetEnvironment(simulator)
        try XCTSkipUnless(Bundle.main.bundleIdentifier == "com.faro.mobile.linuxqa", "Use the separate Faro Pruebas installation on a physical device.")
        #endif
        let center = UNUserNotificationCenter.current()
        let initial = await center.pendingNotificationRequests()
        try XCTSkipUnless(initial.isEmpty, "Use a simulator with an empty schedule.")
        let allowed = try await center.requestAuthorization(options: [.alert, .provisional])
        XCTAssertTrue(allowed)
        let key = "schedule-qa"
        let id = String(FaroNotice.numericId("sched:\(key)"))
        let foreign = "faro-test-unrelated"
        defer { center.removePendingNotificationRequests(withIdentifiers: [id, foreign]) }
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 3600, repeats: false)
        let content = UNMutableNotificationContent()
        content.title = "Before update"
        content.userInfo = ["cap_extra": ["faro": ["scheduled": "reminder"]]]
        try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
        let other = UNMutableNotificationContent()
        other.title = "Independent notice"
        try await center.add(UNNotificationRequest(identifier: foreign, content: other, trigger: trigger))

        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let first = FetchAnswer.Upcoming(key: key, kind: "reminder", at: iso.string(from: Date().addingTimeInterval(3600)),
                                         title: "First title", body: "First body", target: ["kind": .string("today")])
        let revised = FetchAnswer.Upcoming(key: key, kind: "reminder", at: iso.string(from: Date().addingTimeInterval(7200)),
                                           title: "Edited title", body: "Edited body", target: ["kind": .string("conversation"), "agentId": .string("qa")])
        for item in [first, revised] {
            await FaroLockScreen.schedule([item])
            let pending = await center.pendingNotificationRequests()
            let request = try XCTUnwrap(pending.first { $0.identifier == id })
            XCTAssertEqual(pending.count, 2)
            XCTAssertEqual(request.content.title, item.title)
            XCTAssertEqual(request.content.body, item.body)
            let extra = try XCTUnwrap(request.content.userInfo["cap_extra"] as? [String: Any])
            let meta = try XCTUnwrap(extra["faro"] as? [String: Any])
            XCTAssertEqual(meta["at"] as? String, item.at)
            XCTAssertEqual((meta["target"] as? NSDictionary), NSDictionary(dictionary: item.target.mapValues { $0.any }))
            let fire = try XCTUnwrap((request.trigger as? UNTimeIntervalNotificationTrigger)?.nextTriggerDate())
            XCTAssertEqual(fire.timeIntervalSince1970, try XCTUnwrap(iso.date(from: item.at)).timeIntervalSince1970, accuracy: 3)
        }
        await FaroLockScreen.schedule([])
        let remaining = await center.pendingNotificationRequests()
        XCTAssertEqual(remaining.map(\.identifier), [foreign])
    }
}
