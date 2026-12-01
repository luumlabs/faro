import Foundation

/// Bundle ids the helper refuses to act on (env `MACCTL_DENY`, comma-separated).
/// Matching is case-insensitive; an entry ending in `*` is a prefix match (`com.faro.*`).
public struct DenyList: Sendable, Equatable {
    public let entries: [String]

    public init(env: String?) {
        entries = (env ?? "")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
    }

    public func isDenied(_ bundleId: String?) -> Bool {
        guard let b = bundleId?.lowercased(), !b.isEmpty else { return false }
        return entries.contains { e in
            if e.hasSuffix("*") { return b.hasPrefix(String(e.dropLast())) }
            return e == b
        }
    }
}

public struct AppRecord: Equatable, Sendable {
    public var name: String
    public var bundleId: String?
    public var pid: Int32
    public var regular: Bool
    public var active: Bool

    public init(name: String, bundleId: String?, pid: Int32, regular: Bool = true, active: Bool = false) {
        self.name = name; self.bundleId = bundleId; self.pid = pid; self.regular = regular; self.active = active
    }
}

public enum AppMatcher {
    /// Resolves `--app` (name, bundle id, `.app` name, or numeric pid) against running apps.
    /// Tiers: pid, bundle id, exact name, diacritic-insensitive name, then (if allowed) a unique
    /// name prefix of 3+ characters. Regular (Dock) apps win ties.
    public static func match(_ query: String, in apps: [AppRecord], allowPrefix: Bool = true) -> AppRecord? {
        var q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return nil }
        if q.allSatisfy({ $0.isASCII && $0.isNumber }), let pid = Int32(q) {
            return apps.first { $0.pid == pid }
        }
        if q.lowercased().hasSuffix(".app") { q = String(q.dropLast(4)) }
        if q.contains("/") { q = (q as NSString).lastPathComponent }

        let ordered = apps.filter(\.regular) + apps.filter { !$0.regular }
        let lq = q.lowercased()
        if let a = ordered.first(where: { $0.bundleId?.lowercased() == lq }) { return a }
        if let a = ordered.first(where: { $0.name.lowercased() == lq }) { return a }
        let fq = fold(q)
        if let a = ordered.first(where: { fold($0.name) == fq }) { return a }
        if allowPrefix, fq.count >= 3 {
            let hits = apps.filter { $0.regular && fold($0.name).hasPrefix(fq) }
            if hits.count == 1 { return hits[0] }
        }
        return nil
    }

    static func fold(_ s: String) -> String {
        s.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
    }
}
