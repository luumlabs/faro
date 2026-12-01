import Foundation

/// The desktop sends these grants over a signature-verified local socket.
/// Tool arguments cannot mint them. The run and conversation are runtime IDs,
/// never text extracted from a model response or a page.
public struct FaroTaskGrant: Equatable, Sendable {
    public enum Failure: Error { case invalidIdentity, invalidClock, busy, missing, expired, wrongRun }
    public let runID: String
    public let conversationID: String
    public private(set) var expiresAt: TimeInterval
    public static let lifetime: TimeInterval = 45

    public init(runID: String, conversationID: String, now: TimeInterval) throws {
        guard Self.validID(runID), Self.validID(conversationID) else { throw Failure.invalidIdentity }
        guard now.isFinite, now >= 0, (now + Self.lifetime).isFinite else { throw Failure.invalidClock }
        self.runID = runID; self.conversationID = conversationID
        expiresAt = now + Self.lifetime
    }

    public mutating func renew(runID: String, conversationID: String, now: TimeInterval) throws {
        try check(runID: runID, conversationID: conversationID, now: now)
        expiresAt = now + Self.lifetime
    }

    public func check(runID: String, conversationID: String, now: TimeInterval) throws {
        guard now.isFinite, now >= expiresAt - Self.lifetime else { throw Failure.invalidClock }
        guard now < expiresAt else { throw Failure.expired }
        guard self.runID == runID, self.conversationID == conversationID else { throw Failure.wrongRun }
    }

    public static func validID(_ value: String) -> Bool {
        (1...160).contains(value.utf8.count) && value.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }
    }
}
