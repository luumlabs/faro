import Foundation

/// Transport acknowledgement is not proof of an input's effect. Unknown/partial inputs must never be replayed.
public enum CuaEffect: String, Sendable {
    case confirmed, unverified, refused

    public static func classify(_ result: [String: Any]) -> CuaEffect {
        let value = result["structuredContent"] as? [String: Any] ?? result
        let effect = value["effect"] as? String ?? ""
        if value["failed_step"] as? Int != nil { return .refused }
        if result["isError"] as? Bool == true || value["isError"] as? Bool == true || effect == "refused" || value["ok"] as? Bool == false { return .refused }
        if let steps = value["steps"] as? [[String: Any]], !steps.isEmpty {
            let effects = steps.map(classify)
            if effects.contains(.refused) { return .refused }
            return effects.allSatisfy { $0 == .confirmed } ? .confirmed : .unverified
        }
        if effect == "confirmed" { return .confirmed }
        return .unverified
    }
}
