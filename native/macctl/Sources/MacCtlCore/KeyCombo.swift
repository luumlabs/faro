import Foundation

public struct KeyModifiers: OptionSet, Sendable, Hashable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }

    public static let command = KeyModifiers(rawValue: 1 << 0)
    public static let shift = KeyModifiers(rawValue: 1 << 1)
    public static let option = KeyModifiers(rawValue: 1 << 2)
    public static let control = KeyModifiers(rawValue: 1 << 3)
    public static let function = KeyModifiers(rawValue: 1 << 4)

    /// Accepted spellings (lowercased).
    public static let names: [String: KeyModifiers] = [
        "cmd": .command, "command": .command, "meta": .command, "super": .command, "⌘": .command,
        "shift": .shift, "⇧": .shift,
        "alt": .option, "option": .option, "opt": .option, "⌥": .option,
        "ctrl": .control, "control": .control, "ctl": .control, "⌃": .control,
        "fn": .function, "function": .function, "globe": .function,
    ]

    /// "Super_L", "Control_R" (xdotool) → "super", "control".
    public static func baseName(_ token: String) -> String {
        let l = token.lowercased()
        if l.hasSuffix("_l") || l.hasSuffix("_r") { return String(l.dropLast(2)) }
        return l
    }
}

/// What to press: a fixed virtual key code (named keys), or a character that is mapped to a key
/// code at runtime using the current keyboard layout (falls back to the US ANSI layout).
public enum KeyTarget: Equatable, Sendable {
    case keyCode(UInt16)
    case character(Character)
}

public struct KeyCombo: Equatable, Sendable {
    public var modifiers: KeyModifiers
    public var key: KeyTarget

    public init(modifiers: KeyModifiers, key: KeyTarget) {
        self.modifiers = modifiers
        self.key = key
    }

    /// Parses combos like `cmd+shift+t`, `ctrl+alt+delete`, `cmd++`, `f5`, `shift+tab`, `cmd+,`.
    /// Components are separated by `+` and are case-insensitive; letters are always lowercased
    /// (use `shift+` explicitly for capitals).
    public static func parse(_ input: String) throws -> KeyCombo {
        let s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { throw MacCtlError(ErrorCode.invalidArgument, "empty key combo") }

        var modifierTokens: [String]
        var keyToken: String
        if s == "+" {
            modifierTokens = []
            keyToken = "+"
        } else if s.hasSuffix("++") {
            keyToken = "+"
            let prefix = String(s.dropLast(2))
            modifierTokens = prefix.split(separator: "+", omittingEmptySubsequences: false).map {
                $0.trimmingCharacters(in: .whitespaces)
            }
        } else {
            let parts = s.split(separator: "+", omittingEmptySubsequences: false).map {
                $0.trimmingCharacters(in: .whitespaces)
            }
            keyToken = parts.last ?? ""
            modifierTokens = Array(parts.dropLast())
        }
        if modifierTokens.contains(where: { $0.isEmpty }) || keyToken.isEmpty {
            throw MacCtlError(ErrorCode.invalidArgument, "malformed key combo '\(input)' (expected e.g. cmd+shift+t)")
        }

        var mods: KeyModifiers = []
        for tok in modifierTokens {
            guard let m = KeyModifiers.names[tok.lowercased()] ?? KeyModifiers.names[KeyModifiers.baseName(tok)] else {
                throw MacCtlError(ErrorCode.invalidArgument, "unknown modifier '\(tok)' in '\(input)' (use cmd, shift, alt/option, ctrl, fn)")
            }
            mods.insert(m)
        }

        if KeyModifiers.names[keyToken.lowercased()] != nil || KeyModifiers.names[KeyModifiers.baseName(keyToken)] != nil {
            throw MacCtlError(ErrorCode.invalidArgument, "key combo '\(input)' has no non-modifier key")
        }
        return KeyCombo(modifiers: mods, key: try parseKey(keyToken, original: input))
    }

    static func parseKey(_ token: String, original: String) throws -> KeyTarget {
        let lower = token.lowercased()
        // xdotool spellings too: "Page_Up", "KP_0", "BackSpace", "Prior".
        let squashed = lower.replacingOccurrences(of: "_", with: "")
        if let code = KeyCodes.named[lower] ?? KeyCodes.named[squashed] { return .keyCode(code) }
        if let ch = KeyCodes.characterAliases[lower] ?? KeyCodes.characterAliases[squashed] { return .character(ch) }
        if token.count == 1, let ch = token.first {
            return .character(ch.isLetter ? Character(ch.lowercased()) : ch)
        }
        throw MacCtlError(ErrorCode.invalidArgument, "unknown key '\(token)' in '\(original)'")
    }

    /// Parses a modifier list such as `cmd+shift` or `cmd,shift` (used by `click --modifiers`).
    public static func parseModifiers(_ input: String) throws -> KeyModifiers {
        var mods: KeyModifiers = []
        for raw in input.split(whereSeparator: { $0 == "+" || $0 == "," || $0 == " " }) {
            let tok = raw.lowercased()
            guard let m = KeyModifiers.names[tok] else {
                throw MacCtlError(ErrorCode.invalidArgument, "unknown modifier '\(raw)'")
            }
            mods.insert(m)
        }
        return mods
    }
}

public enum KeyCodes {
    /// Named (layout-independent) keys -> macOS virtual key codes (Carbon kVK_*).
    public static let named: [String: UInt16] = [
        "return": 36, "enter": 36, "ret": 36, "kpenter": 76, "numpadenter": 76,
        "tab": 48, "space": 49, "spacebar": 49,
        "delete": 51, "backspace": 51, "bksp": 51,
        "forwarddelete": 117, "fwddelete": 117, "del": 117,
        "escape": 53, "esc": 53,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
        "leftarrow": 123, "rightarrow": 124, "downarrow": 125, "uparrow": 126,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "pgup": 116, "pgdn": 121,
        "help": 114,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111, "f13": 105, "f14": 107, "f15": 113,
        "f16": 106, "f17": 64, "f18": 79, "f19": 80, "f20": 90,
        // xdotool names.
        "prior": 116, "next": 121, "kpprior": 116, "kpnext": 121,
        "kp0": 82, "kp1": 83, "kp2": 84, "kp3": 85, "kp4": 86, "kp5": 87, "kp6": 88, "kp7": 89, "kp8": 91, "kp9": 92,
        "kpdecimal": 65, "kpmultiply": 67, "kpadd": 69, "kpplus": 69, "kpclear": 71, "kpdivide": 75,
        "kpsubtract": 78, "kpminus": 78, "kpequal": 81, "kpequals": 81,
    ]

    /// Word aliases for punctuation keys.
    public static let characterAliases: [String: Character] = [
        "plus": "+", "minus": "-", "hyphen": "-", "dash": "-", "equal": "=", "equals": "=",
        "comma": ",", "period": ".", "dot": ".", "slash": "/", "backslash": "\\",
        "semicolon": ";", "quote": "'", "apostrophe": "'", "grave": "`", "backtick": "`",
        "backquote": "`", "leftbracket": "[", "lbracket": "[", "rightbracket": "]", "rbracket": "]",
    ]

    /// US ANSI layout, unshifted characters.
    public static let ansi: [Character: UInt16] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
        "m": 46, ".": 47, "`": 50, " ": 49,
    ]

    /// US ANSI layout, characters produced with shift.
    public static let ansiShifted: [Character: UInt16] = [
        "!": 18, "@": 19, "#": 20, "$": 21, "^": 22, "%": 23, "+": 24, "(": 25, "&": 26,
        "_": 27, "*": 28, ")": 29, "}": 30, "{": 33, "\"": 39, ":": 41, "|": 42, "<": 43,
        "?": 44, ">": 47, "~": 50,
    ]

    /// Resolves a character on the US ANSI layout. Returns the key code and whether shift is needed.
    public static func ansiResolve(_ c: Character) -> (code: UInt16, shift: Bool)? {
        if let code = ansi[c] { return (code, false) }
        if let code = ansiShifted[c] { return (code, true) }
        if c.isUppercase, let code = ansi[Character(c.lowercased())] { return (code, true) }
        return nil
    }

    public static let arrowKeys: Set<UInt16> = [123, 124, 125, 126]
    /// Keys whose hardware events carry the secondary-fn flag on Apple keyboards.
    public static let fnFlagKeys: Set<UInt16> = [
        123, 124, 125, 126, 115, 119, 116, 121, 117, 114,
        122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
    ]
    /// Keypad key codes (skipped when building a layout map so main-row keys win).
    public static let keypadKeys: Set<UInt16> = [65, 67, 69, 71, 75, 76, 78, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92]

    /// Physical modifier key codes, in press order.
    public static let modifierKeys: [(KeyModifiers, UInt16)] = [
        (.control, 59), (.option, 58), (.shift, 56), (.command, 55),
    ]
}
