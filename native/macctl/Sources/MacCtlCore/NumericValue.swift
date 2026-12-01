import Foundation

/// The number an agent writes for a slider, a stepper or a level («0,5», «50%», «12.5»). A text that is no number is
/// nil: writing it as 0 muted a volume slider and reported that it was set.
public enum NumericValue {
    /// `min` and `max`: the control's own range, when it says one; a percentage is a place in it.
    public static func parse(_ text: String, min: Double?, max: Double?) -> Double? {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\u{00A0}", with: "")
        guard !t.isEmpty else { return nil }
        let percent = t.hasSuffix("%")
        if percent { t = String(t.dropLast()).trimmingCharacters(in: .whitespaces) }
        // A complete group of three after a comma is grouping (1,000); a range that admits only
        // the decimal interpretation disambiguates it. A leading zero is a decimal (0,125).
        if t.contains(",") {
            if t.contains(".") {
                let commaDecimal = t.lastIndex(of: ",")! > t.lastIndex(of: ".")!
                t = commaDecimal ? t.replacingOccurrences(of: ".", with: "").replacingOccurrences(of: ",", with: ".")
                    : t.replacingOccurrences(of: ",", with: "")
            } else {
                let groups = t.split(separator: ",", omittingEmptySubsequences: false)
                let first = String(groups[0]).trimmingCharacters(in: CharacterSet(charactersIn: "+-"))
                let grouped = !first.isEmpty && first.count <= 3 && first != "0"
                    && first.allSatisfy({ $0.isASCII && $0.isNumber })
                    && groups.dropFirst().allSatisfy { $0.count == 3 && $0.allSatisfy { $0.isASCII && $0.isNumber } }
                let decimal = t.replacingOccurrences(of: ",", with: ".")
                let thousands = t.replacingOccurrences(of: ",", with: "")
                func inRange(_ value: Double) -> Bool { (min.map { value >= $0 } ?? true) && (max.map { value <= $0 } ?? true) }
                if grouped, !percent {
                    if let small = Double(decimal), let big = Double(thousands), inRange(small), !inRange(big) { t = decimal }
                    else { t = thousands }
                } else { t = decimal }
            }
        }
        guard !t.isEmpty, t.allSatisfy({ $0.isASCII && ($0.isNumber || "+-.eE".contains($0)) }), let n = Double(t), n.isFinite else { return nil }
        guard percent else { return n }
        guard let lo = min, let hi = max, hi > lo else { return nil }
        return lo + (hi - lo) * n / 100
    }
}
