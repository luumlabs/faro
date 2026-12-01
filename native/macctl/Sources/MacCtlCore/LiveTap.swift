import Foundation

/// What a tap in the person's live view does through accessibility, given what is under her finger and what it is
/// drawn inside (Sources/macctl/Live.swift). A tap is a click, not a search for something to activate:
///   - what she touched does what it offers (its press, or its confirm, pick or open);
///   - what it is drawn inside is pressed only when she touched something that does nothing itself (the label of a
///     button, the icon in a cell), no further than two levels up, and only by a press: a tap never opens or
///     confirms what merely contains the thing under her finger;
///   - a text field, within that same reach, takes the focus instead.
public enum LiveTap {
    public struct Step: Equatable {
        /// 0 is the element she touched, 1 its parent, 2 the parent of that.
        public let level: Int
        /// The accessibility action to perform there; nil for a text field, which is focused.
        public let action: String?
    }

    /// `chain` goes from the touched element upwards and stops before the window. `primary` are the actions that
    /// stand for a click, in order of preference; `text` the roles of text fields.
    public static func step(chain: [(role: String, actions: [String])], primary: [String], text: Set<String>) -> Step? {
        guard let touched = chain.first else { return nil }
        let passive = !primary.contains(where: touched.actions.contains)
        for (level, node) in chain.prefix(passive ? 3 : 1).enumerated() {
            if text.contains(node.role) { return Step(level: level, action: nil) }
            if level == 0 {
                if let action = primary.first(where: node.actions.contains) { return Step(level: 0, action: action) }
            } else if node.actions.contains("AXPress") {
                return Step(level: level, action: "AXPress")
            }
        }
        return nil
    }
}
