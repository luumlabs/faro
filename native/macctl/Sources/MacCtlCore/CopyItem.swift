import CoreGraphics
import Foundation

/// Copy and Cut: the menu items that take the focused field's text to the clipboard. Known by their shortcut (cmd+C,
/// cmd+X), or, in a context menu that shows none, by the title the app's menu bar gives them (`copyTitles`).
public enum CopyItem {
    /// `char` and `modifiers` are the item's AXMenuItemCmdChar and AXMenuItemCmdModifiers (0, or absent, is Command
    /// alone: kAXMenuItemModifier* shift 1, option 2, control 4, no-command 8).
    public static func takesText(char: String?, modifiers: Int?, title: String?, copyTitles: [String]) -> Bool {
        if let ch = char?.trimmingCharacters(in: .whitespaces).uppercased(), ch == "C" || ch == "X", (modifiers ?? 0) == 0 { return true }
        guard let title else { return false }
        return isCopyTitle(title, copyTitles)
    }

    /// Whether a menu title names Copy or Cut, compared as MenuWalker matches a path (case, ellipsis, accents aside).
    public static func isCopyTitle(_ title: String, _ copyTitles: [String]) -> Bool {
        let wanted = MenuPath.loose(title)
        return !wanted.isEmpty && copyTitles.contains { MenuPath.loose($0) == wanted }
    }

    /// Whether a context menu opened over this window: it opens with a corner at the point it was shown for (flipping
    /// to fit the screen), so a corner lies in the window that point is in.
    public static func opensOver(_ window: CGRect, menu: CGRect) -> Bool {
        [CGPoint(x: menu.minX, y: menu.minY), CGPoint(x: menu.maxX, y: menu.minY), CGPoint(x: menu.minX, y: menu.maxY), CGPoint(x: menu.maxX, y: menu.maxY)]
            .contains { $0.x >= window.minX && $0.x <= window.maxX && $0.y >= window.minY && $0.y <= window.maxY }
    }
}
