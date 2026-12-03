import AppKit
import MacCtlCore

/*
 * What the person sees while the agent drives the Mac: a pill at the top of the screen ("Faro está usando tu Mac ·
 * Esc para parar", with a «Parar» button) and the agent's own cursor, which glides to each element it acts on
 * (the person's pointer never moves). Nothing here takes focus or activates an app: non-activating panels at the
 * assistive-technology level, click-through except the pill's button, and left out of screen captures.
 */

/// A panel that never becomes key or main, so clicking it does not activate the helper or steal focus.
final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// A button that reacts to the first click in a non-key panel.
final class PillButton: NSView {
    var title: String
    var action: () -> Void
    var prominent: Bool
    init(title: String, prominent: Bool = false, action: @escaping () -> Void) {
        self.title = title
        self.action = action
        self.prominent = prominent
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 11
        layer?.backgroundColor = (prominent ? NSColor.controlAccentColor : NSColor.white.withAlphaComponent(0.18)).cgColor
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(title)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { action() }
    override func accessibilityPerformPress() -> Bool { action(); return true }
    override var intrinsicContentSize: NSSize {
        let w = (title as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 12, weight: .semibold)]).width
        return NSSize(width: ceil(w) + 22, height: 22)
    }
    override func draw(_ dirtyRect: NSRect) {
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.white]
        let size = (title as NSString).size(withAttributes: attrs)
        (title as NSString).draw(at: NSPoint(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2), withAttributes: attrs)
    }
}

/// Faro's palette on screen: its light on paper (`ui/src/styles/tokens.css`).
enum Ink {
    /// The lamp: Faro's own light, what marks an action of the agent (the same colour its pointer has in the chat).
    static let lamp = NSColor(srgbRed: 0xc2 / 255, green: 0x76 / 255, blue: 0x2e / 255, alpha: 1)
    /// Paper, for the pointer's outline so it reads over any background.
    static let paper = NSColor(srgbRed: 0xfb / 255, green: 0xf8 / 255, blue: 0xf1 / 255, alpha: 1)
}

/// The agent's cursor: a pointer in Faro's light, with a ring that opens where it acts.
///
/// The shape is the arrow everyone reads as a pointer (the one the chat draws over the live picture, `Hand` in
/// ui/src/chat/Live.tsx), filled with the lamp's colour, with a paper outline and a soft shadow so it stays legible
/// on any app. A click opens a ring that spreads and fades.
final class AgentCursorView: NSView {
    private let nib = CAShapeLayer()
    private let seal = CAShapeLayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = false
        // The ring sits under the pointer and starts hidden; it is only animated on a click.
        seal.strokeColor = Ink.lamp.cgColor
        seal.fillColor = .clear
        seal.lineWidth = 1.5
        seal.opacity = 0
        layer?.addSublayer(seal)
        nib.fillColor = Ink.lamp.cgColor
        nib.strokeColor = Ink.paper.cgColor
        nib.lineWidth = 1.4
        nib.lineJoin = .round
        nib.shadowColor = NSColor.black.cgColor
        nib.shadowOpacity = 0.28
        nib.shadowOffset = CGSize(width: 0, height: -1)
        nib.shadowRadius = 2
        layer?.addSublayer(nib)
    }

    required init?(coder: NSCoder) { fatalError() }

    /// The side of the square panel the pointer lives in, and where its tip is inside it (from the top-left corner):
    /// room all around the tip for the ring to open without being cut by the panel's edge.
    static let box: CGFloat = 64
    static let tip: CGFloat = 24

    /// The arrow, as offsets from its tip with y growing down (the way it is drawn on paper). A layer's own space
    /// grows upward, so each point is turned over here: drawn as written, the pointer came out upside down, its tip
    /// two dozen points below the place it was acting on.
    private var nibPath: CGPath {
        let arrow: [(CGFloat, CGFloat)] = [(0, 0), (0, 19.5), (4.9, 15.2), (8.5, 23.1), (12.1, 21.5), (8.5, 13.7), (15, 13.7)]
        let p = CGMutablePath()
        for (i, (dx, dy)) in arrow.enumerated() {
            let point = CGPoint(x: Self.tip + dx, y: Self.box - Self.tip - dy)
            if i == 0 { p.move(to: point) } else { p.addLine(to: point) }
        }
        p.closeSubpath()
        return p
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        nib.frame = bounds
        nib.path = nibPath
        // The ring is its own small square centred on the tip, so it grows from the point of the action.
        seal.frame = CGRect(x: Self.tip - 12, y: Self.box - Self.tip - 12, width: 24, height: 24)
        seal.path = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: 24, height: 24), transform: nil)
        CATransaction.commit()
    }

    /// A ring that spreads and fades where the pointer presses (no focus, no system pointer).
    func stamp() {
        let grow = CABasicAnimation(keyPath: "transform.scale")
        grow.fromValue = 0.35
        grow.toValue = 1.7
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.75
        fade.toValue = 0
        for (animation, key) in [(grow, "stamp.grow"), (fade, "stamp.fade")] {
            animation.duration = 0.42
            animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
            seal.add(animation, forKey: key)
        }
        seal.opacity = 0
    }
}

@MainActor
enum Overlay {
    private static var actionPoint: (point: CGPoint, pid: pid_t, window: CGWindowID, conversation: String?, at: Date, pressed: Bool, sequence: Int)?
    private static var actionSequence = 0

    /// The agent's pointer only, tied to the exact window. Never the owner's system pointer or desktop pixels.
    static func record(_ point: CGPoint?, pid: pid_t, window: CGWindowID?, conversation: String?, pressed: Bool = false) {
        guard let point, let window else { actionPoint = nil; return }
        actionSequence += 1
        actionPoint = (point, pid, window, conversation, Date(), pressed, actionSequence)
    }

    static func liveCursor(pid: pid_t, window: CGWindowID, bounds: CGRect, conversation: String) -> JSON {
        guard !Session.personHasControl, let p = actionPoint, p.pid == pid, p.window == window,
              p.conversation == conversation, Date().timeIntervalSince(p.at) < 60, bounds.width > 0, bounds.height > 0, bounds.contains(p.point) else { return .null }
        return ["x": .double((p.point.x - bounds.minX) / bounds.width), "y": .double((p.point.y - bounds.minY) / bounds.height),
                "pressed": .bool(p.pressed && Date().timeIntervalSince(p.at) < 5), "sequence": .int(p.sequence)]
    }
    static func clearActivity() { actionPoint = nil }
    static var pill: OverlayPanel?
    static var pillText: NSTextField?
    static var pillDetail: NSTextField?
    static var cursor: OverlayPanel?
    /// Click-through cursor window id recorded thread-safely so occlusion checks never blame Faro's own pointer.
    private nonisolated static let cursorLock = NSLock()
    private nonisolated(unsafe) static var cursorWindowNumber: UInt32?
    static var handoffPanel: OverlayPanel?
    static var onHandback: (() -> Void)?
    /// Which fade of the pill is the current one (see PillFade).
    private static var fade = PillFade()

    static let level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.assistiveTechHighWindow)))

    static func panel(_ rect: NSRect, clickThrough: Bool) -> OverlayPanel {
        let p = OverlayPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.level = level
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.ignoresMouseEvents = clickThrough
        p.hidesOnDeactivate = false
        p.isReleasedWhenClosed = false
        p.becomesKeyOnlyIfNeeded = true
        p.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        // Never in a screenshot the agent takes (it would see its own overlay).
        p.sharingType = .none
        return p
    }

    /// Global (top-left origin) rect → Cocoa screen rect.
    static func cocoa(_ r: CGRect) -> NSRect {
        let h = NSScreen.screens.first?.frame.height ?? 0
        return NSRect(x: r.origin.x, y: h - r.origin.y - r.height, width: r.width, height: r.height)
    }

    static func screen(near r: CGRect?) -> NSScreen? {
        guard let r else { return NSScreen.main ?? NSScreen.screens.first }
        let c = cocoa(r)
        let mid = NSPoint(x: c.midX, y: c.midY)
        return NSScreen.screens.first(where: { $0.frame.contains(mid) }) ?? NSScreen.main ?? NSScreen.screens.first
    }

    static func show(agent: String?, app: String?, near: CGRect?) {
        if pill == nil { buildPill() }
        guard let pill, let scr = screen(near: near) else { return }
        let who = agent.map { "\($0) · " } ?? ""
        pillDetail?.stringValue = app.map { "\(who)\($0)" } ?? (agent ?? "")
        pill.contentView?.layoutSubtreeIfNeeded()
        let size = pill.contentView?.fittingSize ?? NSSize(width: 360, height: 40)
        let vf = scr.visibleFrame
        pill.setFrame(NSRect(x: vf.midX - size.width / 2, y: vf.maxY - size.height - 10, width: size.width, height: size.height), display: true)
        // Hidden, or on its way out (a fade-out that has not ended is not «shown»): brought back to full view.
        if fade.show(visible: pill.isVisible) {
            if !pill.isVisible {
                pill.alphaValue = 0
                pill.orderFrontRegardless()
            }
            NSAnimationContext.runAnimationGroup { $0.duration = 0.18; pill.animator().alphaValue = 1 }
        }
    }

    static func buildPill() {
        let p = panel(NSRect(x: 0, y: 0, width: 380, height: 40), clickThrough: false)
        let fx = NSVisualEffectView()
        fx.material = .hudWindow
        fx.blendingMode = .behindWindow
        fx.state = .active
        fx.wantsLayer = true
        fx.layer?.cornerRadius = 20
        fx.layer?.masksToBounds = true
        let dot = NSView()
        dot.wantsLayer = true
        dot.layer?.backgroundColor = NSColor.controlAccentColor.cgColor
        dot.layer?.cornerRadius = 4
        let title = NSTextField(labelWithString: OverlayText.pillTitle.text)
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = .white
        let detail = NSTextField(labelWithString: "")
        detail.font = .systemFont(ofSize: 11)
        detail.textColor = NSColor.white.withAlphaComponent(0.7)
        detail.lineBreakMode = .byTruncatingTail
        let texts = NSStackView(views: [title, detail])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 0
        let stop = PillButton(title: OverlayText.pillStop.text) { EscWatch.stop(reason: "button") }
        let row = NSStackView(views: [dot, texts, stop])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        row.edgeInsets = NSEdgeInsets(top: 7, left: 14, bottom: 7, right: 9)
        row.translatesAutoresizingMaskIntoConstraints = false
        fx.addSubview(row)
        NSLayoutConstraint.activate([
            dot.widthAnchor.constraint(equalToConstant: 8), dot.heightAnchor.constraint(equalToConstant: 8),
            row.leadingAnchor.constraint(equalTo: fx.leadingAnchor), row.trailingAnchor.constraint(equalTo: fx.trailingAnchor),
            row.topAnchor.constraint(equalTo: fx.topAnchor), row.bottomAnchor.constraint(equalTo: fx.bottomAnchor),
            detail.widthAnchor.constraint(lessThanOrEqualToConstant: 320),
        ])
        p.contentView = fx
        p.setAccessibilityLabel(OverlayText.pillLabel.text)
        pill = p
        pillText = title
        pillDetail = detail
    }

    /// The agent's cursor glides to `point` (global coordinates), where it is about to act.
    static func pointAt(_ point: CGPoint?) {
        guard let point, Flags.shared.active, !Guard.locked else { return }
        if cursor == nil {
            let side = AgentCursorView.box
            let c = panel(NSRect(x: 0, y: 0, width: side, height: side), clickThrough: true)
            c.contentView = AgentCursorView(frame: NSRect(x: 0, y: 0, width: side, height: side))
            cursor = c
        }
        guard let cursor else { return }
        if cursor.windowNumber > 0 {
            cursorLock.lock()
            cursorWindowNumber = UInt32(cursor.windowNumber)
            cursorLock.unlock()
        }
        let origin = cocoa(CGRect(x: point.x - AgentCursorView.tip, y: point.y - AgentCursorView.tip, width: AgentCursorView.box, height: AgentCursorView.box)).origin
        if !cursor.isVisible {
            cursor.setFrameOrigin(origin)
            cursor.orderFrontRegardless()
            return
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.16
            ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            cursor.animator().setFrameOrigin(origin)
        }
    }

    /// The agent acts here: its pointer lands and the ring opens, without touching the person's pointer.
    static func tap(_ point: CGPoint?) {
        pointAt(point)
        guard cursor?.isVisible == true, let view = cursor?.contentView as? AgentCursorView else { return }
        view.stamp()
    }

    static func hide() {
        if let pill, pill.isVisible {
            let token = fade.hide()
            NSAnimationContext.runAnimationGroup({ $0.duration = 0.15; pill.animator().alphaValue = 0 }, completionHandler: {
                MainActor.assumeIsolated {
                    switch fade.ended(token, acting: Flags.shared.active) {
                    case .remove: pill.orderOut(nil)
                    case .restore: pill.alphaValue = 1
                    case .superseded: break
                    }
                }
            })
        }
        cursor?.orderOut(nil)
        cursorLock.lock()
        cursorWindowNumber = nil
        cursorLock.unlock()
    }

    nonisolated static func ownCursorWindowId() -> UInt32? {
        cursorLock.lock()
        defer { cursorLock.unlock() }
        return cursorWindowNumber
    }

    // MARK: «Tomar el control»

    static func showHandoff(reason: String, onBack: @escaping () -> Void) {
        hideHandoff()
        onHandback = onBack
        let p = panel(NSRect(x: 0, y: 0, width: 440, height: 64), clickThrough: false)
        let fx = NSVisualEffectView()
        fx.material = .hudWindow
        fx.state = .active
        fx.wantsLayer = true
        fx.layer?.cornerRadius = 16
        fx.layer?.masksToBounds = true
        let title = NSTextField(labelWithString: OverlayText.handoffTitle.text)
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = .white
        let body = NSTextField(wrappingLabelWithString: reason.isEmpty ? OverlayText.handoffBody.text : reason)
        body.font = .systemFont(ofSize: 12)
        body.textColor = NSColor.white.withAlphaComponent(0.8)
        body.maximumNumberOfLines = 3
        let texts = NSStackView(views: [title, body])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 2
        let back = PillButton(title: OverlayText.handoffBack.text, prominent: true) {
            let cb = Overlay.onHandback
            Overlay.hideHandoff()
            cb?()
        }
        let row = NSStackView(views: [texts, back])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 12
        row.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 10, right: 12)
        row.translatesAutoresizingMaskIntoConstraints = false
        fx.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: fx.leadingAnchor), row.trailingAnchor.constraint(equalTo: fx.trailingAnchor),
            row.topAnchor.constraint(equalTo: fx.topAnchor), row.bottomAnchor.constraint(equalTo: fx.bottomAnchor),
            body.widthAnchor.constraint(lessThanOrEqualToConstant: 300),
        ])
        p.contentView = fx
        fx.layoutSubtreeIfNeeded()
        let size = fx.fittingSize
        if let scr = NSScreen.main ?? NSScreen.screens.first {
            let vf = scr.visibleFrame
            p.setFrame(NSRect(x: vf.midX - size.width / 2, y: vf.maxY - size.height - 10, width: size.width, height: size.height), display: true)
        }
        p.orderFrontRegardless()
        handoffPanel = p
    }

    static func hideHandoff() {
        handoffPanel?.orderOut(nil)
        handoffPanel = nil
        onHandback = nil
    }
}
