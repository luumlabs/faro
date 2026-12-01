import Foundation

public enum TypeSegment: Equatable, Sendable {
    /// Text to post as a unicode keyboard event (at most `maxUTF16` UTF-16 units).
    case text(String)
    /// A virtual key to press (Return for newlines, Tab for tabs).
    case key(UInt16)
}

public enum TypeChunker {
    public static let returnKey: UInt16 = 36
    public static let tabKey: UInt16 = 48

    /// Hard limit of UTF-16 units per CGEvent unicode string.
    public static let eventUTF16Limit = 20

    /// Splits text into keyboard events of at most `graphemesPerEvent` grapheme clusters (and at
    /// most `maxUTF16` UTF-16 units) without breaking clusters (emoji, accented letters).
    /// Newlines become Return presses, tabs become Tab presses. One grapheme per event is the
    /// robust default: many non-text-view key handlers only read the first character of an event.
    public static func segments(_ text: String, graphemesPerEvent: Int = 1, maxUTF16: Int = eventUTF16Limit) -> [TypeSegment] {
        let limit = max(1, maxUTF16)
        let perEvent = max(1, graphemesPerEvent)
        var currentCount = 0
        var out: [TypeSegment] = []
        var current = ""
        var currentUnits = 0

        func flush() {
            if !current.isEmpty { out.append(.text(current)) }
            current = ""
            currentUnits = 0
            currentCount = 0
        }

        for ch in text {
            if ch == "\n" || ch == "\r" || ch == "\r\n" || ch == "\u{2028}" || ch == "\u{2029}" {
                flush()
                out.append(.key(returnKey))
                continue
            }
            if ch == "\t" {
                flush()
                out.append(.key(tabKey))
                continue
            }
            let units = ch.utf16.count
            if units > limit {
                // A single grapheme longer than the limit (rare ZWJ sequences): split by scalar.
                flush()
                var piece = ""
                var pieceUnits = 0
                for scalar in ch.unicodeScalars {
                    let u = String(scalar).utf16.count
                    if pieceUnits + u > limit, !piece.isEmpty {
                        out.append(.text(piece))
                        piece = ""
                        pieceUnits = 0
                    }
                    piece.unicodeScalars.append(scalar)
                    pieceUnits += u
                }
                if !piece.isEmpty { out.append(.text(piece)) }
                continue
            }
            if currentUnits + units > limit || currentCount >= perEvent { flush() }
            current.append(ch)
            currentUnits += units
            currentCount += 1
        }
        flush()
        return out
    }
}

public enum TextUtil {
    /// Truncates to `max` characters, appending "…" when cut.
    public static func truncate(_ s: String, _ max: Int) -> String {
        guard s.count > max else { return s }
        return String(s.prefix(max)) + "…"
    }

    public static func nonEmpty(_ s: String?) -> String? {
        guard let s, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return s
    }
}
