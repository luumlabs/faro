/// Which elements of an app are private to her, decided apart from Accessibility so that it can be tested with trees
/// made up for the purpose (Sources/macctl/PrivateInput.swift asks the app and calls these).
public enum PrivateScope {
    /// Pruned once at a request boundary; all fields of one process share its liveness lookup.
    /// A silent element is retained; only a positively invalid ordinary field is dropped.
    public static func live<Mark, Process: Hashable>(_ marks: [Mark], process: (Mark) -> Process,
                                                    alive: (Process) -> Bool, gone: (Mark) -> Bool) -> [Mark] {
        var live: [Process: Bool] = [:]
        return marks.filter { mark in
            let key = process(mark)
            let running = live[key] ?? alive(key)
            live[key] = running
            return running && !gone(mark)
        }
    }

    /// How many ancestors above an element are looked at for a mark: the text a field draws is an element of its own,
    /// and a field is a few levels inside its window.
    public static let ancestors = 11

    /// Whether `node` is marked or inside something marked. `itself`: its ancestors were already read and found open
    /// (a crawl coming down from them), so only the node is looked up.
    public static func covered<Node>(_ node: Node, marked: (Node) -> Bool, parent: (Node) -> Node?, itself: Bool) -> Bool {
        if marked(node) { return true }
        if itself { return false }
        var up = parent(node)
        for _ in 0..<ancestors {
            guard let current = up else { break }
            if marked(current) { return true }
            up = parent(current)
        }
        return false
    }

    /// Whether the app's keys, and its Copy and Cut, go to a field holding a secret Faro wrote.
    /// - `secrets`: the fields that hold one (none: false).
    /// - `focus`: the app's focused element, when it names one: whether it is in one of those fields, and whether it is a
    ///   menu (one open over the field). In a field: true. In anything but a menu: false.
    /// - When the app names no focus, or a menu, the field itself says whether it has the focus, counted only in the
    ///   window Copy acts on (`target`, asked only then; nil when it names none, and then any focused field counts). A
    ///   field that names no window is not told apart.
    public static func secretFocused<Field, Window>(
        secrets: [Field],
        focus: (inSecret: Bool, isMenu: Bool)?,
        hasFocus: (Field) -> Bool,
        window: (Field) -> Window?,
        target: () -> ((Window) -> Bool)?
    ) -> Bool {
        if secrets.isEmpty { return false }
        if let focus {
            if focus.inSecret { return true }
            guard focus.isMenu else { return false }
        }
        let focused = secrets.filter(hasFocus)
        if focused.isEmpty { return false }
        guard let acts = target() else { return true }
        return focused.contains { field in
            guard let shown = window(field) else { return true }
            return acts(shown)
        }
    }
}
