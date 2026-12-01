import Foundation

public enum MenuPath {
    /// Splits `File>Save As…` into components. `\>` escapes a literal `>`.
    public static func parse(_ input: String) throws -> [String] {
        var parts: [String] = []
        var current = ""
        var escaping = false
        for ch in input {
            if escaping {
                current.append(ch)
                escaping = false
            } else if ch == "\\" {
                escaping = true
            } else if ch == ">" {
                parts.append(current)
                current = ""
            } else {
                current.append(ch)
            }
        }
        if escaping { current.append("\\") }
        parts.append(current)
        let trimmed = parts.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard !trimmed.isEmpty, !trimmed.contains(where: { $0.isEmpty }) else {
            throw MacCtlError(ErrorCode.invalidArgument, "invalid menu path '\(input)' (expected e.g. \"File>Save As…\")")
        }
        return trimmed
    }

    /// Case-insensitive comparison key: trims, collapses whitespace (incl. NBSP), and drops a
    /// trailing ellipsis ("…" or "...").
    public static func normalize(_ title: String) -> String {
        var s = title.replacingOccurrences(of: "\u{00A0}", with: " ")
        s = s.trimmingCharacters(in: .whitespacesAndNewlines)
        while true {
            if s.hasSuffix("…") {
                s = String(s.dropLast())
            } else if s.hasSuffix("...") {
                s = String(s.dropLast(3))
            } else {
                break
            }
            s = s.trimmingCharacters(in: .whitespaces)
        }
        let collapsed = s.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        return collapsed.lowercased()
    }

    /// Like `normalize` but also ignores diacritics ("Edicion" matches "Edición").
    public static func loose(_ title: String) -> String {
        normalize(title).folding(options: [.diacriticInsensitive, .caseInsensitive, .widthInsensitive], locale: nil)
    }

    /// Index of the title matching `query`: exact normalized match first, then diacritic-insensitive.
    public static func match(_ query: String, in titles: [String?]) -> Int? {
        let q = normalize(query)
        if let i = titles.firstIndex(where: { $0.map(normalize) == q }) { return i }
        let lq = loose(query)
        return titles.firstIndex(where: { $0.map(loose) == lq })
    }
}
