import Foundation
import UserNotifications
import XCTest
@testable import FaroNoticeShared

final class FaroNoticeConcurrencyTests: XCTestCase {
    private func category(_ id: String, title: String = "Answer") -> UNNotificationCategory {
        UNNotificationCategory(identifier: id, actions: [UNNotificationAction(identifier: "yes", title: title, options: [])], intentIdentifiers: [], options: [])
    }
    private func write(_ categories: [UNNotificationCategory], to url: URL) throws {
        let data = try NSKeyedArchiver.archivedData(withRootObject: categories, requiringSecureCoding: true)
        try data.write(to: url, options: .atomic)
    }
    private func read(_ url: URL) -> [UNNotificationCategory] {
        guard let data = try? Data(contentsOf: url) else { return [] }
        return (try? NSKeyedUnarchiver.unarchivedObject(ofClasses: [NSArray.self, UNNotificationCategory.self], from: data) as? [UNNotificationCategory]) ?? []
    }
    private func waitFor(_ file: URL) async throws {
        let end = Date().addingTimeInterval(8)
        while !FileManager.default.fileExists(atPath: file.path) {
            if Date() > end { throw NSError(domain: "fixture barrier timed out", code: 1) }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
    }

    // The subprocess uses only temporary archives as the shared record store and fake iOS category centre.
    // No process calls FaroCategoryStore, UNUserNotificationCenter.current or any Keychain API.
    func testRegistryWorker() async throws {
        guard let path = ProcessInfo.processInfo.environment["FARO_TEST_CATEGORY_DIRECTORY"],
              let role = ProcessInfo.processInfo.environment["FARO_TEST_CATEGORY_ROLE"] else { return }
        let dir = URL(fileURLWithPath: path), center = dir.appendingPathComponent("center")
        var firstWrite = true
        let registry = FaroNoticeCategories(save: { c in
            try! self.write([c], to: dir.appendingPathComponent("record-" + c.identifier))
        }, stored: {
            ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [])
                .filter { $0.lastPathComponent.hasPrefix("record-") }.flatMap(self.read)
        }, read: { Set(self.read(center)) }, write: { categories in
            if role == "extension", firstWrite {
                firstWrite = false
                try! Data().write(to: dir.appendingPathComponent("extension-has-old-snapshot"))
                try! await self.waitFor(dir.appendingPathComponent("app-finished"))
            }
            try! self.write(Array(categories), to: center)
        })
        await registry.register([category(role)])
        try Data().write(to: dir.appendingPathComponent(role + "-finished"))
    }

    func testTwoProcessesRepairAnOlderWriterAfterTheOtherReturns() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try write([category("unrelated")], to: dir.appendingPathComponent("center"))
        func worker(_ role: String) throws -> Process {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
            p.arguments = ["-XCTest", "FaroNoticeSharedTests.FaroNoticeConcurrencyTests/testRegistryWorker", Bundle(for: Self.self).bundleURL.path]
            var env = ProcessInfo.processInfo.environment
            env["FARO_TEST_CATEGORY_DIRECTORY"] = dir.path
            env["FARO_TEST_CATEGORY_ROLE"] = role
            p.environment = env
            p.standardOutput = FileHandle.nullDevice
            p.standardError = FileHandle.nullDevice
            try p.run()
            return p
        }
        let ext = try worker("extension")
        defer { if ext.isRunning { ext.terminate() } }
        try await waitFor(dir.appendingPathComponent("extension-has-old-snapshot"))
        let app = try worker("app")
        defer { if app.isRunning { app.terminate() } }
        try await waitFor(dir.appendingPathComponent("extension-finished"))
        app.waitUntilExit(); ext.waitUntilExit()
        XCTAssertEqual(app.terminationStatus, 0)
        XCTAssertEqual(ext.terminationStatus, 0)
        XCTAssertEqual(Set(read(dir.appendingPathComponent("center")).map(\.identifier)), ["app", "extension", "unrelated"])
    }

    func testAnEmptyWebViewRegistrationAndAnUpdatedQuestionPreserveOtherCategories() async {
        var stored: [String: UNNotificationCategory] = ["extension": category("extension")]
        var center: Set<UNNotificationCategory> = [category("unrelated")]
        let registry = FaroNoticeCategories(save: { stored[$0.identifier] = $0 }, stored: { Array(stored.values) }, read: { center }, write: { center = $0 })
        await registry.register([])
        XCTAssertEqual(Set(center.map(\.identifier)), ["extension", "unrelated"])
        await registry.register([category("extension", title: "Updated")])
        XCTAssertEqual(center.first { $0.identifier == "extension" }?.actions.first?.title, "Updated")
        XCTAssertEqual(center.count, 2)
    }

    func testAnUnavailableCategoryServiceCannotHoldTheExtensionForever() async {
        var saved: [UNNotificationCategory] = []
        let registry = FaroNoticeCategories(save: { saved.append($0) }, stored: { saved }, read: { [] }, write: { _ in })
        await registry.register([category("retry-later")], verificationWindow: 0)
        XCTAssertEqual(saved.map(\.identifier), ["retry-later"], "the next call can restore the durable category")
    }

    func testAnIndividualCategorySecureArchiveKeepsItsButtons() throws {
        let original = category("persisted")
        let data = try NSKeyedArchiver.archivedData(withRootObject: original, requiringSecureCoding: true)
        let decoded = try XCTUnwrap(NSKeyedUnarchiver.unarchivedObject(ofClass: UNNotificationCategory.self, from: data))
        XCTAssertEqual(decoded, original)
        XCTAssertEqual(decoded.actions.first?.title, "Answer")
    }

    func testWebViewActionsKeepAuthenticationReviewAndLocalizedText() throws {
        let c = try XCTUnwrap(FaroNotice.category(from: ["id": "faro-ask-test", "iosHiddenPreviewsBodyPlaceholder": "Question", "actions": [
            ["id": "review", "title": "Review", "foreground": true],
            ["id": "private", "title": "Done", "requiresAuthentication": true, "foreground": true],
            ["id": "text", "title": "Write", "input": true, "inputButtonTitle": "Send", "inputPlaceholder": "Your answer"],
            ["id": "delete", "title": "Delete", "destructive": true]
        ]]))
        XCTAssertEqual(c.actions.map(\.identifier), ["review", "private", "text", "delete"])
        XCTAssertEqual(c.hiddenPreviewsBodyPlaceholder, "Question")
        XCTAssertEqual(c.actions[0].options, [.foreground])
        XCTAssertEqual(c.actions[1].options, [.foreground, .authenticationRequired])
        XCTAssertEqual(c.actions[3].options, [.destructive])
        let input = try XCTUnwrap(c.actions[2] as? UNTextInputNotificationAction)
        XCTAssertEqual(input.textInputButtonTitle, "Send")
        XCTAssertEqual(input.textInputPlaceholder, "Your answer")
    }

    func testSilentApnsTimeoutSettlesOnceAndLateCallbacksServeNewWaiters() throws {
        let registration = FaroPushRegistration()
        var first: [Result<String, Error>] = [], second: [Result<String, Error>] = []
        let expired = registration.add { first.append($0) }
        registration.timeout(expired)
        XCTAssertEqual(first.count, 1)
        let result = try XCTUnwrap(first.first)
        XCTAssertThrowsError(try result.get())
        let next = registration.add { second.append($0) }
        registration.timeout(expired) // A timer from an older registration cannot expire the new one.
        XCTAssertTrue(second.isEmpty)
        registration.finish(.success("late-token"))
        XCTAssertEqual(try second.first?.get(), "late-token")
        registration.timeout(next)
        registration.finish(.success("another-token"))
        XCTAssertEqual(first.count, 1); XCTAssertEqual(second.count, 1)
    }

    func testApnsSuccessAndFailureDrainAllConcurrentWaitersExactlyOnce() throws {
        let registration = FaroPushRegistration()
        var successes: [String] = [], errors = 0
        for _ in 0..<20 { registration.add { successes.append(try! $0.get()) } }
        registration.finish(.success("token"))
        XCTAssertEqual(successes, Array(repeating: "token", count: 20))
        for _ in 0..<3 { registration.add { if case .failure = $0 { errors += 1 } } }
        registration.finish(.failure(FaroPushRegistration.Failure.timedOut))
        registration.finish(.success("unused"))
        XCTAssertEqual(errors, 3)
    }
}
