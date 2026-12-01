import Foundation

public struct Frame: Equatable, Sendable {
    public var x: Double, y: Double, w: Double, h: Double
    public init(x: Double, y: Double, w: Double, h: Double) {
        self.x = x; self.y = y; self.w = w; self.h = h
    }
    public var json: JSON {
        ["x": .double(round1(x)), "y": .double(round1(y)), "w": .double(round1(w)), "h": .double(round1(h))]
    }
}

/// One accessibility element as reported by `tree`.
public struct TreeNode: Equatable, Sendable {
    public var ref: String
    public var role: String?
    public var subrole: String?
    public var title: String?
    public var label: String?
    public var value: String?
    public var placeholder: String?
    public var identifier: String?
    public var enabled: Bool?
    public var focused: Bool?
    public var frame: Frame?
    public var actions: [String]
    public var children: [TreeNode]
    /// Children that exist but are not included (depth/size limits).
    public var more: Int

    public init(
        ref: String, role: String? = nil, subrole: String? = nil, title: String? = nil,
        label: String? = nil, value: String? = nil, placeholder: String? = nil,
        identifier: String? = nil, enabled: Bool? = nil, focused: Bool? = nil, frame: Frame? = nil,
        actions: [String] = [], children: [TreeNode] = [], more: Int = 0
    ) {
        self.ref = ref; self.role = role; self.subrole = subrole; self.title = title
        self.label = label; self.value = value; self.placeholder = placeholder
        self.identifier = identifier; self.enabled = enabled; self.focused = focused
        self.frame = frame; self.actions = actions; self.children = children; self.more = more
    }

    public var json: JSON {
        var o = JSONObject()
        o.set("ref", .string(ref))
        o.set("role", .from(role))
        o.setIfPresent("subrole", subrole)
        o.setIfPresent("title", title)
        o.setIfPresent("label", label)
        o.setIfPresent("value", value)
        o.setIfPresent("placeholder", placeholder)
        o.setIfPresent("identifier", identifier)
        o.setIfPresent("enabled", enabled)
        o.setIfPresent("focused", focused)
        if let frame { o.set("frame", frame.json) }
        o.set("actions", .array(actions.map { .string($0) }))
        if more > 0 { o.set("more", .int(more)) }
        if !children.isEmpty { o.set("children", .array(children.map(\.json))) }
        return o.json
    }

    /// Total number of nodes in this subtree (including self).
    public var count: Int { 1 + children.reduce(0) { $0 + $1.count } }
}

public enum TreePruner {
    /// Purely structural containers that may be collapsed when they carry no text/action.
    public static let structuralRoles: Set<String> = [
        "AXGroup", "AXScrollArea", "AXSplitGroup", "AXLayoutArea", "AXLayoutItem", "AXUnknown",
        "AXGenericElement",
    ]
    /// Leaf roles dropped entirely when they carry no text/action.
    public static let droppableLeafRoles: Set<String> = structuralRoles.union(["AXStaticText", "AXImage"])
    /// Actions nearly every element exposes; they do not make a node "interactive".
    public static let passiveActions: Set<String> = [
        "AXScrollToVisible", "AXShowDefaultUI", "AXShowAlternateUI", "AXShowMenu",
    ]
    /// Actions hidden from the text rendering (noise for an LLM).
    public static let hiddenTextActions: Set<String> = ["AXScrollToVisible", "AXShowDefaultUI", "AXShowAlternateUI"]
    /// Actions every menu element exposes; hidden from text for menu roles.
    public static let menuNoiseActions: Set<String> = ["AXCancel", "AXPick"]

    public static func hasText(_ n: TreeNode) -> Bool {
        TextUtil.nonEmpty(n.title) != nil || TextUtil.nonEmpty(n.label) != nil
            || TextUtil.nonEmpty(n.value) != nil || TextUtil.nonEmpty(n.placeholder) != nil
    }

    public static func hasMeaningfulAction(_ n: TreeNode) -> Bool {
        n.actions.contains { !passiveActions.contains($0) }
    }

    /// True when the node is a structural container with nothing for the agent to read or do.
    public static func isBare(_ n: TreeNode) -> Bool {
        !hasText(n) && !hasMeaningfulAction(n) && n.focused != true
    }

    /// Heuristic used while crawling: a bare structural node with exactly one child will
    /// probably be collapsed, so it should not consume depth budget.
    public static func isCollapsibleCandidate(role: String?, hasText: Bool, childCount: Int) -> Bool {
        childCount == 1 && !hasText && structuralRoles.contains(role ?? "AXUnknown")
    }

    /// Prunes below `root` (the root itself is always kept):
    ///  - bare structural nodes with a single child are replaced by that child (refs keep the
    ///    full raw path, so they stay resolvable)
    ///  - bare structural/static-text/image leaves are dropped
    public static func prune(_ root: TreeNode) -> TreeNode {
        var r = root
        r.children = root.children.flatMap(pruneSubtree)
        return r
    }

    static func pruneSubtree(_ node: TreeNode) -> [TreeNode] {
        var n = node
        n.children = node.children.flatMap(pruneSubtree)
        // Menu separators: untitled, disabled, childless menu items.
        if n.role == "AXMenuItem", n.enabled == false, n.children.isEmpty, n.more == 0, !hasText(n) { return [] }
        guard isBare(n), n.more == 0 else { return [n] }
        let role = n.role ?? "AXUnknown"
        if n.children.isEmpty, droppableLeafRoles.contains(role) { return [] }
        if n.children.count == 1, structuralRoles.contains(role) { return n.children }
        return [n]
    }

    /// Keeps at most `max` nodes in breadth-first order (so the overview survives and deep
    /// detail is cut first). Parents of removed nodes get their `more` count increased.
    public static func limit(_ roots: [TreeNode], max: Int) -> (roots: [TreeNode], dropped: Int) {
        let total = roots.reduce(0) { $0 + $1.count }
        guard total > max else { return (roots, 0) }
        var kept = Set<[Int]>()
        var queue: [[Int]] = roots.indices.map { [$0] }
        var head = 0
        while head < queue.count, kept.count < max {
            let p = queue[head]
            head += 1
            kept.insert(p)
            let n = node(at: p, in: roots)
            for i in n.children.indices { queue.append(p + [i]) }
        }
        func rebuild(_ n: TreeNode, _ p: [Int]) -> TreeNode {
            var out = n
            var kids: [TreeNode] = []
            var removed = 0
            for (i, c) in n.children.enumerated() {
                let cp = p + [i]
                if kept.contains(cp) { kids.append(rebuild(c, cp)) } else { removed += 1 }
            }
            out.children = kids
            out.more += removed
            return out
        }
        var result: [TreeNode] = []
        for (i, r) in roots.enumerated() where kept.contains([i]) {
            result.append(rebuild(r, [i]))
        }
        return (result, total - kept.count)
    }

    static func node(at path: [Int], in roots: [TreeNode]) -> TreeNode {
        var n = roots[path[0]]
        for i in path.dropFirst() { n = n.children[i] }
        return n
    }
}

/// Compact indented text rendering, e.g. `[w0/3/1] AXButton "Guardar" (AXPress)`.
public enum TreeText {
    public static func render(_ node: TreeNode, frames: Bool, indent: Int = 0, into lines: inout [String]) {
        lines.append(String(repeating: "  ", count: indent) + line(node, frames: frames))
        for c in node.children { render(c, frames: frames, indent: indent + 1, into: &lines) }
    }

    public static func line(_ n: TreeNode, frames: Bool) -> String {
        var s = "[\(n.ref)] \(n.role ?? "AXUnknown")"
        if let sr = TextUtil.nonEmpty(n.subrole), sr != "AXUnknown" { s += ":" + sr }
        let title = TextUtil.nonEmpty(n.title)
        let label = TextUtil.nonEmpty(n.label)
        let value = TextUtil.nonEmpty(n.value)
        let name = title ?? label ?? (n.role == "AXStaticText" ? value : nil)
        if let name { s += " " + quote(name) }
        if let title, let label, title != label { s += " desc=" + quote(label) }
        if let value, value != name { s += " value=" + quote(value) }
        if let p = TextUtil.nonEmpty(n.placeholder) { s += " placeholder=" + quote(p) }
        let isMenu = n.role == "AXMenuItem" || n.role == "AXMenuBarItem" || n.role == "AXMenu"
        let acts = n.actions.filter {
            !TreePruner.hiddenTextActions.contains($0) && !(isMenu && TreePruner.menuNoiseActions.contains($0))
        }
        if !acts.isEmpty { s += " (" + acts.joined(separator: ", ") + ")" }
        if n.enabled == false { s += " disabled" }
        if n.focused == true { s += " focused" }
        if frames, let f = n.frame {
            s += " @\(num(f.x)),\(num(f.y)) \(num(f.w))x\(num(f.h))"
        }
        if n.more > 0 { s += " (+\(n.more) more)" }
        return s
    }

    public static func quote(_ s: String) -> String {
        var out = "\""
        for ch in s {
            switch ch {
            case "\\": out += "\\\\"
            case "\"": out += "\\\""
            case "\n", "\r\n", "\r": out += "\\n"
            case "\t": out += "\\t"
            default: out.append(ch)
            }
        }
        return out + "\""
    }

    static func num(_ d: Double) -> String { JSON.format(round1(d)) }
}

/// AX action names. Custom actions (NSAccessibilityCustomAction) are reported by AppKit as
/// "Name:Copy\nTarget:0x0\nSelector:(null)"; we show "Copy" and map it back when performing.
public enum AXActionName {
    public static func display(_ raw: String) -> String {
        guard raw.hasPrefix("Name:") else { return raw }
        let rest = raw.dropFirst(5)
        let name = rest.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first ?? rest
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? raw : trimmed
    }

    /// The raw action string to perform for a requested name (raw, display, or case variant).
    public static func resolve(_ requested: String, available: [String]) -> String? {
        if available.contains(requested) { return requested }
        let lower = requested.lowercased()
        if let raw = available.first(where: { $0.lowercased() == lower }) { return raw }
        return available.first(where: { display($0).lowercased() == lower })
    }
}
