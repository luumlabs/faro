import Foundation

/// Text the agent types into a page's field (typeOnPage), line by line. Every kind of line break ends a line, the
/// Unicode separators too (the caller types the break: Shift+Return in a field of several lines, a space in a one-line
/// one; typed as a character, U+2028 and U+2029 would be a bare Return). Anything else stays in its line and is typed
/// as everywhere else: a tab is the Tab key (TypeChunker).
public enum AgentText {
    public static func typingNote(before: String?, after: String?, background: Bool) -> String {
        if let before, let after, before == after {
            return background ? "the original field did not change; verify where the keys landed before retrying with foreground: true"
                : "the original field did not change; verify where the keys landed before typing again"
        }
        if before == nil || after == nil { return "typed key by key; the field value could not be verified" }
        return "typed key by key"
    }

    static let breaks: Set<Character> = ["\n", "\r", "\r\n", "\u{2028}", "\u{2029}", "\u{85}"]

    public static func lines(_ text: String) -> [String] {
        var out: [String] = []
        var current = ""
        for ch in text {
            if breaks.contains(ch) {
                out.append(current)
                current = ""
                continue
            }
            current.append(ch)
        }
        out.append(current)
        return out
    }
}
