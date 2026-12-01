import Foundation

/// Root of an element reference.
///  - `w<N>`  window N of the app's AXWindows list (front-to-back order)
///  - `m`     the app's menu bar (`m/2` = third menu bar item, `m/2/0/5` = an item in its menu)
///  - `f`     the app's focused UI element
///  - `a`     the application element itself (children include windows, menu bar, open menus)
public enum RefRoot: Equatable, Sendable {
    case window(Int)
    case menuBar
    case focused
    case application
}

/// A stable path to an AX element: root followed by child indices into AXChildren,
/// e.g. `w0/3/1`. Paths always use raw AXChildren indices, so they stay resolvable even when
/// `tree` collapses structural nodes in its output.
public struct RefPath: Equatable, Sendable, CustomStringConvertible {
    public var root: RefRoot
    public var path: [Int]

    public init(root: RefRoot, path: [Int] = []) {
        self.root = root
        self.path = path
    }

    public static func parse(_ input: String) throws -> RefPath {
        let s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        func bad(_ why: String) -> MacCtlError {
            MacCtlError(ErrorCode.invalidArgument, "invalid ref '\(input)': \(why) (expected e.g. w0/3/1, m/2, f, a/1)")
        }
        guard !s.isEmpty else { throw bad("empty") }
        let parts = s.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let head = parts[0].lowercased()
        let root: RefRoot
        switch head {
        case "m": root = .menuBar
        case "f": root = .focused
        case "a": root = .application
        default:
            guard head.hasPrefix("w"), head.count > 1 else { throw bad("unknown root '\(parts[0])'") }
            guard let n = parseIndex(String(head.dropFirst())) else { throw bad("bad window index '\(parts[0])'") }
            root = .window(n)
        }
        var path: [Int] = []
        for comp in parts.dropFirst() {
            guard !comp.isEmpty else { throw bad("empty path component") }
            guard let n = parseIndex(comp) else { throw bad("'\(comp)' is not a child index") }
            path.append(n)
        }
        return RefPath(root: root, path: path)
    }

    static func parseIndex(_ s: String) -> Int? {
        guard !s.isEmpty, s.count <= 6, s.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
        return Int(s)
    }

    public var rootString: String {
        switch root {
        case .window(let n): return "w\(n)"
        case .menuBar: return "m"
        case .focused: return "f"
        case .application: return "a"
        }
    }

    public var description: String {
        ([rootString] + path.map(String.init)).joined(separator: "/")
    }

    public func child(_ index: Int) -> RefPath {
        RefPath(root: root, path: path + [index])
    }
}
