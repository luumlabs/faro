import Foundation

/// The words the helper puts on the Mac's screen (the pill with «Parar», the «Tienes el control» panel) and in its
/// accessibility labels, in the language of the Mac: Faro ships Spanish and English, and anyone whose Mac is set to
/// another language gets English. The one place these strings live, so a test can see that none lacks a language.
public enum OverlayLanguage: String, Sendable, CaseIterable {
    case es, en

    /// `override` (MACCTL_LANG) names it outright; otherwise the first of the Mac's preferred languages decides: Spanish
    /// if it is Spanish, English for every other.
    public static func resolve(override: String?, preferred: [String]) -> OverlayLanguage {
        func pick(_ tag: String) -> OverlayLanguage? {
            let t = tag.lowercased()
            if t.hasPrefix("es") && (t.count == 2 || !(t.dropFirst(2).first?.isLetter ?? false)) { return .es }
            if t.hasPrefix("en") && (t.count == 2 || !(t.dropFirst(2).first?.isLetter ?? false)) { return .en }
            return nil
        }
        if let o = override, let l = pick(o.trimmingCharacters(in: .whitespaces)) { return l }
        guard let first = preferred.first else { return .en }
        return pick(first) ?? .en
    }

    /// The Mac's language now.
    public static var current: OverlayLanguage {
        resolve(override: ProcessInfo.processInfo.environment["MACCTL_LANG"], preferred: Locale.preferredLanguages)
    }
}

public enum OverlayText: CaseIterable, Sendable {
    /// The pill shown while the agent drives the Mac, its Stop button and its accessibility label.
    case pillTitle, pillStop, pillLabel
    /// The panel she gets with «Tomar el control»: its title, what it says when no reason came with it, its button.
    case handoffTitle, handoffBody, handoffBack
    /// The reason the Mac is held awake while the agent acts (what Activity Monitor and `pmset -g assertions` show).
    case powerReason

    private var words: (es: String, en: String) {
        switch self {
        case .pillTitle: return ("Faro está usando tu Mac · Esc para parar", "Faro is using your Mac · Esc to stop")
        case .pillStop: return ("Parar", "Stop")
        case .pillLabel: return ("Faro está usando tu Mac. Pulsa Esc para parar.", "Faro is using your Mac. Press Esc to stop.")
        case .handoffTitle: return ("Tienes el control de tu Mac", "You have control of your Mac")
        case .handoffBody: return ("El agente está en pausa hasta que se lo devuelvas.", "The agent is paused until you give control back.")
        case .handoffBack: return ("Devolver el control", "Give control back")
        case .powerReason: return ("Faro está usando tu Mac", "Faro is using your Mac")
        }
    }

    public func text(_ language: OverlayLanguage) -> String {
        language == .es ? words.es : words.en
    }

    public var text: String { text(OverlayLanguage.current) }
}
