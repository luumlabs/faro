import AppKit

// A fixed, separate application for setup's real AX and ScreenCaptureKit test.
// It contains no user data, network calls, scripts or arbitrary action surface.
@MainActor final class ValidationFixture: NSObject {
    private let window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 460, height: 220),
        styleMask: [.titled, .closable], backing: .buffered, defer: false)
    private let label = NSTextField(labelWithString: "Counter: 0")
    private var count = 0
    override init() {
        super.init()
        window.title = "Faro · Protected Access Test"
        window.backgroundColor = .systemBlue
        window.isReleasedWhenClosed = false
        label.frame = NSRect(x: 70, y: 120, width: 300, height: 40)
        label.font = .systemFont(ofSize: 30)
        label.textColor = .white
        label.setAccessibilityIdentifier("faro-validation-counter")
        let button = NSButton(title: "Faro · Test", target: self, action: #selector(increment))
        button.setAccessibilityIdentifier("faro-validation-increment")
        button.frame = NSRect(x: 70, y: 50, width: 240, height: 44)
        window.contentView?.addSubview(label)
        window.contentView?.addSubview(button)
    }
    func show() { window.makeKeyAndOrderFront(nil) }
    @objc private func increment() { count += 1; label.stringValue = "Counter: \(count)" }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.finishLaunching()
let fixture = ValidationFixture()
fixture.show()
FileHandle.standardOutput.write(Data("ready\n".utf8))
withExtendedLifetime(fixture) { app.run() }
