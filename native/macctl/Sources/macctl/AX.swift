import AppKit
import ApplicationServices
import MacCtlCore

/// Accessibility helpers. Every call goes through the messaging timeout configured in
/// `AXH.prepare`, so an unresponsive app costs at most ~1.5s per call.
enum AXH {
    static let messagingTimeout: Float = 1.5
    static let valueLimit = 200
    static let slowAckWarning =
        "the app did not acknowledge within \(messagingTimeout)s (often because it opened a modal dialog); verify with tree or screenshot"

    // MARK: Setup

    static func setGlobalTimeout() {
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), messagingTimeout)
    }

    /// Application element for `pid` with the messaging timeout applied.
    static func appElement(_ pid: pid_t) -> AXUIElement {
        setGlobalTimeout()
        let el = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(el, messagingTimeout)
        return el
    }

    /// Electron/Chromium apps only build their AX tree when asked to. Harmless elsewhere.
    static func enableManualAccessibility(_ app: AXUIElement, appName: String) throws {
        let (current, readErr) = copy(app, "AXManualAccessibility")
        try checkResponsive(readErr, app: appName)  // fail fast on a hung app
        if bool(current) == true { return }
        let err = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        if err == .success {
            debugLog("enabled AXManualAccessibility; waiting for tree")
            Apps.pause(0.3)
        }
    }

    // MARK: Attribute access

    static func copy(_ el: AXUIElement, _ attr: String) -> (AnyObject?, AXError) {
        var v: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(el, attr as CFString, &v)
        return (err == .success ? v : nil, err)
    }

    static func get(_ el: AXUIElement, _ attr: String) -> AnyObject? { copy(el, attr).0 }

    /// Fetches several attributes in one IPC round trip. Missing attributes come back nil.
    static func multi(_ el: AXUIElement, _ attrs: [String]) -> ([AnyObject?], AXError) {
        var out: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(
            el, attrs as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &out)
        if err == .success, let arr = out as? [AnyObject] {
            var res: [AnyObject?] = arr.map { isErrorValue($0) ? nil : $0 }
            while res.count < attrs.count { res.append(nil) }
            return (res, .success)
        }
        if err == .cannotComplete { return (Array(repeating: nil, count: attrs.count), err) }
        // Some elements reject batched reads; fall back to one call per attribute.
        var res: [AnyObject?] = []
        var firstErr = AXError.success
        for a in attrs {
            let (v, e) = copy(el, a)
            if e == .cannotComplete { return (Array(repeating: nil, count: attrs.count), e) }
            if firstErr == .success, e != .success, e != .noValue, e != .attributeUnsupported { firstErr = e }
            res.append(v)
        }
        let anyValue = res.contains { $0 != nil }
        return (res, anyValue ? .success : (firstErr == .success ? err : firstErr))
    }

    static func isErrorValue(_ v: AnyObject) -> Bool {
        if v is NSNull { return true }
        if CFGetTypeID(v) == AXValueGetTypeID() { return AXValueGetType(v as! AXValue) == .axError }
        return false
    }

    static func string(_ v: AnyObject?) -> String? {
        guard let v else { return nil }
        let t = CFGetTypeID(v)
        if t == CFStringGetTypeID() { return (v as! CFString) as String }
        if t == CFAttributedStringGetTypeID() { return CFAttributedStringGetString((v as! CFAttributedString)) as String }
        return nil
    }

    static func bool(_ v: AnyObject?) -> Bool? {
        guard let v else { return nil }
        let t = CFGetTypeID(v)
        if t == CFBooleanGetTypeID() { return CFBooleanGetValue((v as! CFBoolean)) }
        if t == CFNumberGetTypeID() { return (v as! NSNumber).intValue != 0 }
        return nil
    }

    /// Stringifies an AXValue-ish attribute for display.
    static func stringify(_ v: AnyObject?) -> String? {
        guard let v else { return nil }
        if let s = string(v) { return s }
        let t = CFGetTypeID(v)
        if t == CFBooleanGetTypeID() { return CFBooleanGetValue((v as! CFBoolean)) ? "true" : "false" }
        if t == CFNumberGetTypeID() { return (v as! NSNumber).stringValue }
        if t == CFURLGetTypeID() { return ((v as! CFURL) as URL).absoluteString }
        if t == CFDateGetTypeID() { return ISO8601DateFormatter().string(from: (v as! CFDate) as Date) }
        if t == AXValueGetTypeID() {
            let ax = v as! AXValue
            switch AXValueGetType(ax) {
            case .cgPoint:
                var p = CGPoint.zero
                if AXValueGetValue(ax, .cgPoint, &p) { return "\(JSON.format(round1(p.x))),\(JSON.format(round1(p.y)))" }
            case .cgSize:
                var s = CGSize.zero
                if AXValueGetValue(ax, .cgSize, &s) { return "\(JSON.format(round1(s.width)))x\(JSON.format(round1(s.height)))" }
            case .cgRect:
                var r = CGRect.zero
                if AXValueGetValue(ax, .cgRect, &r) {
                    return "\(JSON.format(round1(r.origin.x))),\(JSON.format(round1(r.origin.y))) \(JSON.format(round1(r.width)))x\(JSON.format(round1(r.height)))"
                }
            case .cfRange:
                var r = CFRange()
                if AXValueGetValue(ax, .cfRange, &r) { return "\(r.location)+\(r.length)" }
            default: break
            }
        }
        return nil
    }

    static func element(_ v: AnyObject?) -> AXUIElement? {
        guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
        return (v as! AXUIElement)
    }

    static func elements(_ v: AnyObject?) -> [AXUIElement] {
        guard let v else { return [] }
        if let one = element(v) { return [one] }
        guard let arr = v as? [AnyObject] else { return [] }
        return arr.compactMap { element($0) }
    }

    static func children(_ el: AXUIElement) -> [AXUIElement] {
        elements(get(el, kAXChildrenAttribute))
    }

    static func point(_ v: AnyObject?) -> CGPoint? {
        guard let v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        var p = CGPoint.zero
        return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
    }

    static func size(_ v: AnyObject?) -> CGSize? {
        guard let v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        var s = CGSize.zero
        return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
    }

    static func frame(_ el: AXUIElement) -> CGRect? {
        let (vals, _) = multi(el, [kAXPositionAttribute, kAXSizeAttribute])
        guard let p = point(vals[0]), let s = size(vals[1]) else { return nil }
        return CGRect(origin: p, size: s)
    }

    static func actions(_ el: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(el, &names) == .success, let arr = names as? [String] else { return [] }
        return arr
    }

    static func isSettable(_ el: AXUIElement, _ attr: String) -> Bool {
        var settable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(el, attr as CFString, &settable) == .success && settable.boolValue
    }

    @discardableResult
    static func set(_ el: AXUIElement, _ attr: String, _ value: AnyObject) -> AXError {
        AXUIElementSetAttributeValue(el, attr as CFString, value)
    }

    // MARK: Node info

    static let infoAttrs: [String] = [
        "AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXPlaceholderValue",
        "AXEnabled", "AXFocused", "AXPosition", "AXSize", "AXIdentifier", "AXChildren",
        "AXMenuItemMarkChar",
    ]

    /// Roles whose visible label often lives in a separate AXTitleUIElement.
    static let labelledRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton", "AXCheckBox", "AXSlider",
        "AXSecureTextField", "AXIncrementor", "AXDateField", "AXColorWell",
    ]

    struct Fetched {
        var node: TreeNode
        var children: [AXUIElement]
        var error: AXError
    }

    /// `reached`: the element was come to from its parent in a crawl, which read that parent and found it open: only
    /// the element itself can be private then, and its ancestors are not asked again for every node of the tree.
    static func fetch(_ el: AXUIElement, ref: String, withActions: Bool = true, reached: Bool = false) -> Fetched {
        let (v, err) = multi(el, infoAttrs)
        var n = TreeNode(ref: ref)
        if err == .cannotComplete { return Fetched(node: n, children: [], error: err) }
        n.role = string(v[0])
        n.subrole = string(v[1])
        n.title = string(v[2]).map { TextUtil.truncate($0, valueLimit) }
        n.label = string(v[3]).map { TextUtil.truncate($0, valueLimit) }
        if n.subrole != "AXSecureTextField" && n.role != "AXSecureTextField" {
            n.value = stringify(v[4]).map { TextUtil.truncate($0, valueLimit) }
        }
        n.placeholder = string(v[5]).map { TextUtil.truncate($0, valueLimit) }
        n.enabled = bool(v[6])
        n.focused = bool(v[7])
        if let p = point(v[8]), let s = size(v[9]) {
            n.frame = Frame(x: Double(p.x), y: Double(p.y), w: Double(s.width), h: Double(s.height))
        }
        n.identifier = string(v[10])
        let kids = elements(v[11])
        if n.value == nil, let mark = TextUtil.nonEmpty(string(v[12])) { n.value = mark }  // menu checkmark
        if withActions { n.actions = actions(el).map(AXActionName.display) }
        if TextUtil.nonEmpty(n.title) == nil, TextUtil.nonEmpty(n.label) == nil,
           let role = n.role, labelledRoles.contains(role),
           let titleEl = element(get(el, "AXTitleUIElement"))
        {
            let (tv, _) = multi(titleEl, ["AXValue", "AXTitle", "AXDescription"])
            n.label = (string(tv[0]) ?? string(tv[1]) ?? string(tv[2])).map { TextUtil.truncate($0, valueLimit) }
        }
        if PrivateInput.shared.contains(el, itself: reached) {
            n.value = "[private input]"; n.title = nil; n.label = "Private field"; n.placeholder = nil
            n.subrole = "AXSecureTextField"
            return Fetched(node: n, children: [], error: err)
        }
        return Fetched(node: n, children: kids, error: err)
    }

    /// Small summary of an element for action results.
    static func summary(_ el: AXUIElement, ref: String) -> JSON {
        let f = fetch(el, ref: ref, withActions: false)
        var o = JSONObject()
        o.set("ref", .string(ref))
        o.set("role", .from(f.node.role))
        o.setIfPresent("subrole", f.node.subrole)
        o.setIfPresent("title", f.node.title)
        o.setIfPresent("label", f.node.label)
        o.setIfPresent("value", f.node.value)
        return o.json
    }

    // MARK: Errors

    static func checkResponsive(_ err: AXError, app: String) throws {
        if err == .cannotComplete {
            throw MacCtlError(ErrorCode.appNotResponding, "\(app) did not answer accessibility requests within \(messagingTimeout)s")
        }
        if err == .apiDisabled {
            throw MacCtlError(ErrorCode.noAccessibility, Perm.accessibilityHint)
        }
    }

    static func describe(_ err: AXError) -> String {
        switch err {
        case .success: return "success"
        case .failure: return "failure"
        case .illegalArgument: return "illegal argument"
        case .invalidUIElement: return "element no longer exists"
        case .invalidUIElementObserver: return "invalid observer"
        case .cannotComplete: return "app did not respond in time"
        case .attributeUnsupported: return "attribute unsupported"
        case .actionUnsupported: return "action unsupported"
        case .notificationUnsupported: return "notification unsupported"
        case .notImplemented: return "not implemented by the app"
        case .notificationAlreadyRegistered: return "notification already registered"
        case .notificationNotRegistered: return "notification not registered"
        case .apiDisabled: return "accessibility API disabled (no permission)"
        case .noValue: return "no value"
        case .parameterizedAttributeUnsupported: return "parameterized attribute unsupported"
        case .notEnoughPrecision: return "not enough precision"
        @unknown default: return "AXError \(err.rawValue)"
        }
    }
}

// MARK: - Ref resolution

enum Resolver {
    /// Resolves a ref against the app. Throws `ref_not_found` with a hint when the UI changed.
    static func resolve(_ ref: RefPath, app: AXUIElement, appName: String) throws -> AXUIElement {
        var el: AXUIElement
        switch ref.root {
        case .application:
            el = app
        case .menuBar:
            let (v, err) = AXH.copy(app, kAXMenuBarAttribute)
            try AXH.checkResponsive(err, app: appName)
            guard let bar = AXH.element(v) else {
                throw MacCtlError(ErrorCode.refNotFound, "\(appName) has no accessible menu bar")
            }
            el = bar
        case .focused:
            let (v, err) = AXH.copy(app, kAXFocusedUIElementAttribute)
            try AXH.checkResponsive(err, app: appName)
            guard let f = AXH.element(v) else {
                throw MacCtlError(ErrorCode.refNotFound, "\(appName) has no focused element")
            }
            el = f
        case .window(let i):
            let (v, err) = AXH.copy(app, kAXWindowsAttribute)
            try AXH.checkResponsive(err, app: appName)
            let wins = AXH.elements(v)
            guard i < wins.count else {
                throw MacCtlError(ErrorCode.refNotFound, "ref \(ref): \(appName) has \(wins.count) window(s); re-run `tree`")
            }
            el = wins[i]
        }
        var walked = RefPath(root: ref.root)
        for idx in ref.path {
            let (v, err) = AXH.copy(el, kAXChildrenAttribute)
            try AXH.checkResponsive(err, app: appName)
            let kids = AXH.elements(v)
            guard idx < kids.count else {
                throw MacCtlError(
                    ErrorCode.refNotFound,
                    "ref \(ref): \(walked) has \(kids.count) children, no index \(idx). The UI changed; re-run `tree`.")
            }
            el = kids[idx]
            walked = walked.child(idx)
        }
        return el
    }
}

// MARK: - Tree crawl

struct CrawlLimits {
    var maxDepth: Int
    var maxVisits: Int
    var deadline: Date
}

final class RawNode {
    var node: TreeNode
    var childElements: [AXUIElement]
    var kids: [RawNode] = []
    init(_ f: AXH.Fetched) {
        node = f.node
        childElements = f.children
    }

    func toTree() -> TreeNode {
        var n = node
        n.children = kids.map { $0.toTree() }
        n.more = childElements.count - kids.count
        return n
    }
}

struct CrawlResult {
    var root: TreeNode
    var visited: Int
    var truncated: Bool
    var warning: String?
}

enum Crawler {
    /// Breadth-first crawl so that, when limits hit, the overview survives and deep detail is cut.
    /// Bare single-child structural containers do not consume depth (they get collapsed later).
    /// `idFor` names nodes by a stable element id (the resident engine's registry) instead of their index path.
    static func crawl(_ rootEl: AXUIElement, ref: RefPath, limits: CrawlLimits, appName: String, idFor: ((AXUIElement) -> String)? = nil) throws -> CrawlResult {
        let first = AXH.fetch(rootEl, ref: idFor?(rootEl) ?? ref.description)
        try AXH.checkResponsive(first.error, app: appName)
        if first.error == .invalidUIElement {
            throw MacCtlError(ErrorCode.refNotFound, "ref \(ref) no longer exists; re-run `tree`")
        }
        let root = RawNode(first)
        var queue: [(AXUIElement, RawNode, Int, RefPath)] = [(rootEl, root, 0, ref)]
        var head = 0
        var visited = 1
        var truncated = false
        var stalls = 0
        var warning: String?

        crawl: while head < queue.count {
            let (_, raw, depth, path) = queue[head]
            head += 1
            if raw.childElements.isEmpty { continue }
            // Depth cut: children stay unexpanded and are reported via `more`.
            if depth >= limits.maxDepth || path.path.count >= 64 { continue }
            for (i, childEl) in raw.childElements.enumerated() {
                if visited >= limits.maxVisits {
                    truncated = true
                    warning = warning ?? "node limit reached"
                    break crawl
                }
                if Date() > limits.deadline {
                    truncated = true
                    warning = "time budget exhausted; tree is partial"
                    break crawl
                }
                let childRef = path.child(i)
                let f = AXH.fetch(childEl, ref: idFor?(childEl) ?? childRef.description, reached: true)
                visited += 1
                if f.error == .cannotComplete {
                    stalls += 1
                    if stalls >= 3 {
                        truncated = true
                        warning = "\(appName) stopped answering accessibility requests; tree is partial"
                        break crawl
                    }
                }
                let child = RawNode(f)
                raw.kids.append(child)
                let collapsible = TreePruner.isCollapsibleCandidate(
                    role: f.node.role, hasText: TreePruner.hasText(f.node), childCount: f.children.count)
                queue.append((childEl, child, collapsible ? depth : depth + 1, childRef))
            }
        }
        return CrawlResult(root: root.toTree(), visited: visited, truncated: truncated, warning: warning)
    }
}
