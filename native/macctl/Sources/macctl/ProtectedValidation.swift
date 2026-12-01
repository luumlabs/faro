import AppKit
@preconcurrency import ApplicationServices
import CryptoKit
import FaroLockedUseKit
import MacCtlCore
@preconcurrency import ScreenCaptureKit
import Security

/// Fixed native fixture, real AX click/readback and window capture. No caller
/// supplies a target, image, expected counter or a claimed validation result.
@MainActor enum ProtectedValidation {
    static let fixtureID = "com.faro.locked-use.validationfixture"
    private static func failure() -> MacCtlError {
        MacCtlError(ErrorCode.actionFailed, "Protected-access native validation did not pass")
    }

    static func run(probe: LockedUseKeychainProbe) async throws {
        try ProtectedAccess.validate()
        let matches = NSRunningApplication.runningApplications(withBundleIdentifier: fixtureID)
        guard matches.count == 1, let app = matches.first,
              let team = try LockedUseSigningIdentity.current().teamIdentifier else { throw failure() }
        var code: SecCode?
        var requirement: SecRequirement?
        let expression = "identifier \"\(fixtureID)\" and anchor apple generic and certificate leaf[subject.OU] = \"\(team)\""
        guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid as String: NSNumber(value: app.processIdentifier)] as CFDictionary, [], &code) == errSecSuccess,
              let code, SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess else { throw failure() }
        func verify() throws {
            try ProtectedAccess.validate()
            guard !app.isTerminated, SecCodeCheckValidity(code, [], requirement) == errSecSuccess else { throw failure() }
        }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        var visited = [AXUIElement]()
        var buttons = [AXUIElement](), counters = [AXUIElement]()
        func visit(_ element: AXUIElement, depth: Int) throws {
            guard depth <= 12, visited.count < 200 else { throw failure() }
            if visited.contains(where: { CFEqual($0, element) }) { return }
            visited.append(element)
            AXUIElementSetMessagingTimeout(element, 0.2)
            let identifier = AXH.string(AXH.get(element, kAXIdentifierAttribute))
            if identifier == "faro-validation-increment" { buttons.append(element) }
            if identifier == "faro-validation-counter" { counters.append(element) }
            for child in AXH.children(element) { try visit(child, depth: depth + 1) }
        }
        try verify(); try visit(root, depth: 0)
        guard buttons.count == 1, counters.count == 1 else { throw failure() }
        func counter() throws -> Int {
            let value = AXH.string(AXH.get(counters[0], kAXValueAttribute)) ?? ""
            guard value.hasPrefix("Counter: "), let count = Int(value.dropFirst(9)), count >= 0, count < Int.max else { throw failure() }
            return count
        }
        func imageHash() async throws -> Data {
            try verify()
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            let windows = content.windows.filter { $0.owningApplication?.processID == app.processIdentifier && $0.title == "Faro · Protected Access Test" }
            guard windows.count == 1 else { throw failure() }
            let filter = SCContentFilter(desktopIndependentWindow: windows[0])
            let config = SCStreamConfiguration()
            config.width = 920; config.height = 440; config.showsCursor = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            guard let bytes = image.dataProvider?.data, CFDataGetLength(bytes) > 0 else { throw failure() }
            try verify()
            return Data(SHA256.hash(data: bytes as Data))
        }
        let before = try counter(), beforeImage = try await imageHash()
        try verify()
        guard AXUIElementPerformAction(buttons[0], kAXPressAction as CFString) == .success else { throw failure() }
        try await Task.sleep(for: .milliseconds(250))
        try verify()
        guard try counter() == before + 1, try await imageHash() != beforeImage else { throw failure() }
        try probe.verify()
    }
}
