import Foundation

/// Minimal JSON value with ordered object keys (stable, LLM-friendly output).
public indirect enum JSON: Sendable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([JSON])
    case object([(String, JSON)])
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral,
    ExpressibleByFloatLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral
{
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .int(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(floatLiteral value: Double) { self = .double(value) }
    public init(arrayLiteral elements: JSON...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSON)...) { self = .object(elements) }
    public init(nilLiteral: ()) { self = .null }
}

public extension JSON {
    static func from(_ s: String?) -> JSON { s.map { .string($0) } ?? .null }
    static func from(_ b: Bool?) -> JSON { b.map { .bool($0) } ?? .null }
    static func from(_ i: Int?) -> JSON { i.map { .int($0) } ?? .null }
    static func from(_ d: Double?) -> JSON { d.map { .double($0) } ?? .null }

    /// Object field lookup (last occurrence wins). nil for non-objects / missing keys.
    subscript(key: String) -> JSON? {
        guard case .object(let fields) = self else { return nil }
        return fields.last(where: { $0.0 == key })?.1
    }

    var stringValue: String? { if case .string(let s) = self { return s }; return nil }
    var boolValue: Bool? { if case .bool(let b) = self { return b }; return nil }
    var intValue: Int? { if case .int(let i) = self { return i }; return nil }
    var arrayValue: [JSON]? { if case .array(let a) = self { return a }; return nil }

    /// Compact, single-line serialization.
    func serialized() -> String {
        var out = ""
        write(into: &out)
        return out
    }

    private func write(into out: inout String) {
        switch self {
        case .null: out += "null"
        case .bool(let b): out += b ? "true" : "false"
        case .int(let i): out += String(i)
        case .double(let d): out += JSON.format(d)
        case .string(let s): JSON.escape(s, into: &out)
        case .array(let items):
            out += "["
            for (i, item) in items.enumerated() {
                if i > 0 { out += "," }
                item.write(into: &out)
            }
            out += "]"
        case .object(let fields):
            out += "{"
            for (i, (k, v)) in fields.enumerated() {
                if i > 0 { out += "," }
                JSON.escape(k, into: &out)
                out += ":"
                v.write(into: &out)
            }
            out += "}"
        }
    }

    static func format(_ d: Double) -> String {
        guard d.isFinite else { return "null" }
        if d == d.rounded(), abs(d) < 1e15 { return String(Int(d)) }
        return String(d)
    }

    static func escape(_ s: String, into out: inout String) {
        out += "\""
        for scalar in s.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\u{2028}": out += "\\u2028"
            case "\u{2029}": out += "\\u2029"
            default:
                if scalar.value < 0x20 || scalar.value == 0x7F {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        out += "\""
    }
}

/// Ordered object builder that skips absent values.
public struct JSONObject: Sendable {
    public private(set) var fields: [(String, JSON)] = []
    public init() {}
    public init(_ json: JSON) {
        if case .object(let f) = json { fields = f }
    }

    public mutating func set(_ key: String, _ value: JSON) {
        if let i = fields.firstIndex(where: { $0.0 == key }) {
            fields[i].1 = value
        } else {
            fields.append((key, value))
        }
    }

    /// Sets non-empty strings only.
    public mutating func setIfPresent(_ key: String, _ value: String?) {
        if let v = value, !v.isEmpty { set(key, .string(v)) }
    }

    public mutating func setIfPresent(_ key: String, _ value: Bool?) {
        if let v = value { set(key, .bool(v)) }
    }

    public mutating func setIfPresent(_ key: String, _ value: Int?) {
        if let v = value { set(key, .int(v)) }
    }

    public mutating func merge(_ other: JSON) {
        if case .object(let f) = other { for (k, v) in f { set(k, v) } }
    }

    public var json: JSON { .object(fields) }
}

/// Rounds to one decimal place (frames/coordinates).
public func round1(_ d: Double) -> Double { (d * 10).rounded() / 10 }

/// Rounds to four decimal places (scales).
public func round4(_ d: Double) -> Double { (d * 10000).rounded() / 10000 }
