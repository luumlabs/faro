// Throwaway AppKit app for the opt-in macctl integration test (server/test/macctl-integracion.test.ts). One window with
// a secure text field (what Faro writes a password into) and a normal one, and an Edit menu with Copy and Cut. It does
// nothing else and is only ever driven by the helper under test.
import AppKit

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    @objc func cutFired(_ sender: Any?) { window.title = "cut-fired" }
    @objc func copyFired(_ sender: Any?) { window.title = "copy-fired" }
    func applicationDidFinishLaunching(_ note: Notification) {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu(); appItem.submenu = appMenu
        appMenu.addItem(withTitle: "Quit FaroItApp", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit"); editItem.submenu = edit
        // Always enabled, and they only say they ran (in the window title): a secure field disables the real ones, and
        // the test must see that the helper refused, not that the app did. They never touch a pasteboard.
        let cut = NSMenuItem(title: "Cut", action: #selector(cutFired(_:)), keyEquivalent: "x"); cut.target = self
        let copy = NSMenuItem(title: "Copy", action: #selector(copyFired(_:)), keyEquivalent: "c"); copy.target = self
        edit.addItem(cut)
        edit.addItem(copy)
        NSApp.mainMenu = main

        window = NSWindow(contentRect: NSRect(x: 220, y: 220, width: 420, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "FaroItApp window"
        let secure = NSSecureTextField(frame: NSRect(x: 20, y: 90, width: 380, height: 24))
        secure.setAccessibilityIdentifier("secure-field")
        secure.setAccessibilityLabel("Secret field")
        let plain = NSTextField(frame: NSRect(x: 20, y: 40, width: 380, height: 24))
        plain.setAccessibilityIdentifier("plain-field")
        plain.setAccessibilityLabel("Plain field")
        window.contentView?.addSubview(secure)
        window.contentView?.addSubview(plain)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: false)
    }
}
let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
