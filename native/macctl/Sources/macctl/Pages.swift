import ApplicationServices
import MacCtlCore

/// The web pages an app shows, as the app itself reports them through accessibility (an AXWebArea and its AXURL),
/// never as a page says of itself. A frame is a web area of its own inside its page's.
enum Pages {
    /// Controls and lists that hold no page: looking for one does not go into them (a tab strip is hundreds of
    /// buttons, a bookmarks or history window thousands of rows).
    private static let leaves: Set<String> = [
        "AXButton", "AXRadioButton", "AXCheckBox", "AXStaticText", "AXTextField", "AXTextArea", "AXComboBox", "AXImage",
        "AXMenuButton", "AXPopUpButton", "AXSlider", "AXLink", "AXMenuBar", "AXMenu", "AXMenuItem", "AXScrollBar",
        "AXTable", "AXOutline", "AXRow", "AXColumn", "AXCell",
    ]

    static func url(_ area: AXUIElement) -> String? { AXH.stringify(AXH.get(area, kAXURLAttribute)) }

    /// The web areas an element is in, its own document first and the tab's page last. Nil when the chain of parents
    /// does not end (a broken app): what is around the element is then unknown, not empty.
    static func around(_ el: AXUIElement) -> [AXUIElement]? {
        var areas: [AXUIElement] = []
        var node: AXUIElement? = el
        // Bounded: a page nests deep, but a parent chain that never ends is a broken app.
        for _ in 0..<512 {
            guard let e = node else { return areas }
            if AXH.string(AXH.get(e, kAXRoleAttribute)) == "AXWebArea" { areas.append(e) }
            node = AXH.element(AXH.get(e, kAXParentAttribute))
        }
        return nil
    }

    /// The pages a window shows: its web areas that are inside no other (the tab's page, and a side panel or an
    /// extension's pop-up when it has one). Bounded in size and time; what it did not reach it does not report.
    static func top(of window: AXUIElement) -> [AXUIElement] {
        var found: [AXUIElement] = []
        var level = [window]
        var visited = 0
        let deadline = Date().addingTimeInterval(1)
        for _ in 0..<32 {
            var next: [AXUIElement] = []
            for el in level {
                visited += 1
                if visited > 3000 || Date() > deadline { return found }
                let (v, _) = AXH.multi(el, [kAXRoleAttribute, kAXChildrenAttribute])
                let role = AXH.string(v[0]) ?? ""
                if role == "AXWebArea" { found.append(el) } else if !leaves.contains(role) { next += AXH.elements(v[1]) }
            }
            if next.isEmpty { break }
            level = next
        }
        return found
    }

    /// Where those pages are, as the server is told (WebPage.place): each once, in order.
    static func places(_ areas: [AXUIElement]) -> [String] {
        var out: [String] = []
        for place in areas.compactMap({ WebPage.place(of: url($0)) }) where !out.contains(place) { out.append(place) }
        return out
    }
}
