import AppKit
import ApplicationServices
import CoreGraphics
import MacCtlCore

struct CGWindowInfo {
    var id: CGWindowID
    var pid: pid_t
    var owner: String?
    var title: String?
    var bounds: CGRect
    var layer: Int
    var alpha: Double
}

/// Window listing via CGWindowList (works without any permission; titles need Screen Recording).
enum Windows {
    static func onScreen() -> [CGWindowInfo] {
        list(options: [.optionOnScreenOnly, .excludeDesktopElements])
    }
    static func all() -> [CGWindowInfo] { list(options: [.optionAll, .excludeDesktopElements]) }
    private static func list(options: CGWindowListOption) -> [CGWindowInfo] {
        guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID)
            as? [[String: Any]]
        else { return [] }
        return list.compactMap { w in
            guard let num = w[kCGWindowNumber as String] as? NSNumber,
                  let pid = w[kCGWindowOwnerPID as String] as? NSNumber,
                  let b = w[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: b as CFDictionary)
            else { return nil }
            return CGWindowInfo(
                id: CGWindowID(num.uint32Value), pid: pid_t(pid.int32Value),
                owner: w[kCGWindowOwnerName as String] as? String,
                title: w[kCGWindowName as String] as? String,
                bounds: rect,
                layer: (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
                alpha: (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1)
        }
    }

    /// Snapshot list of visible windows in front-to-back order for pure occlusion diagnostics.
    static func snapshots() -> [WindowSnapshot] {
        onScreen().map { w in
            let app = NSRunningApplication(processIdentifier: w.pid)
            return WindowSnapshot(
                id: w.id,
                pid: w.pid,
                appName: app.map(Apps.name) ?? w.owner,
                bundleId: app?.bundleIdentifier,
                title: w.title,
                x: Double(w.bounds.origin.x),
                y: Double(w.bounds.origin.y),
                width: Double(w.bounds.size.width),
                height: Double(w.bounds.size.height),
                layer: w.layer,
                alpha: w.alpha,
                isRegular: app?.activationPolicy == .regular
            )
        }
    }

    /// Owner of the topmost visible window containing the point (front-to-back order), ignoring Faro's click-through cursor.
    static func ownerPID(at p: CGPoint) -> pid_t? {
        let ignored: Set<UInt32> = Overlay.ownCursorWindowId().map { [$0] } ?? []
        return WindowDiagnostics.ownerPID(at: (Double(p.x), Double(p.y)), windows: snapshots(), ignoredWindowIds: ignored)
    }

    /// Privacy-safe diagnosis of target window state and any covering window/app at `point` or over the target window.
    static func diagnose(
        targetPid: pid_t,
        targetWindow: CGWindowID? = nil,
        targetEl: AXUIElement? = nil,
        point: CGPoint? = nil
    ) -> TargetWindowDiagnosis {
        let app = NSRunningApplication(processIdentifier: targetPid)
        let appName = app.map(Apps.name) ?? "pid \(targetPid)"
        let bundleId = app?.bundleIdentifier
        let hidden = app?.isHidden ?? false
        var minimized = false
        var winTitle: String?
        var bounds: PointRect?
        if AXIsProcessTrusted() {
            let win = targetEl ?? {
                let appEl = AXH.appElement(targetPid)
                return AXH.element(AXH.get(appEl, kAXFocusedWindowAttribute)) ?? AXH.element(AXH.get(appEl, kAXMainWindowAttribute))
            }()
            if let win {
                minimized = AXH.bool(AXH.get(win, kAXMinimizedAttribute)) ?? false
                winTitle = AXH.string(AXH.get(win, kAXTitleAttribute))
                if let fr = AXH.frame(win) {
                    bounds = PointRect(x: Double(fr.origin.x), y: Double(fr.origin.y), width: Double(fr.size.width), height: Double(fr.size.height))
                }
            }
        }
        let snaps = snapshots()
        if winTitle == nil, let wid = targetWindow {
            winTitle = snaps.first { $0.id == wid && $0.pid == targetPid }?.title
        }
        let ignored: Set<UInt32> = Overlay.ownCursorWindowId().map { [$0] } ?? []
        return WindowDiagnostics.diagnose(
            windows: snaps,
            targetPid: targetPid,
            targetAppName: appName,
            targetBundleId: bundleId,
            targetWindowId: targetWindow,
            targetWindowBounds: bounds,
            targetWindowTitle: winTitle,
            targetMinimized: minimized,
            targetHidden: hidden,
            frontmostPid: Apps.frontmost()?.processIdentifier,
            point: point.map { (Double($0.x), Double($0.y)) },
            ignoredWindowIds: ignored,
            deny: Safety.deny,
            privateWindowIds: PrivateInput.shared.protectedWindowIds()
        )
    }

    /// The app's frontmost normal (layer 0) on-screen window.
    static func frontWindow(pid: pid_t) -> CGWindowInfo? {
        onScreen().first { $0.pid == pid && $0.layer == 0 && $0.alpha > 0.01 && $0.bounds.width > 1 && $0.bounds.height > 1 }
    }

    static func frameJSON(_ r: CGRect) -> JSON {
        Frame(x: Double(r.origin.x), y: Double(r.origin.y), w: Double(r.width), h: Double(r.height)).json
    }

    static func list(app: NSRunningApplication?) throws -> JSON {
        var out = JSONObject()
        if let app {
            out.set("app", Apps.info(app))
            if Perm.accessibility {
                AXH.setGlobalTimeout()
                let appEl = AXH.appElement(app.processIdentifier)
                let (v, err) = AXH.copy(appEl, kAXWindowsAttribute)
                try AXH.checkResponsive(err, app: Apps.name(app))
                let focused = AXH.element(AXH.get(appEl, kAXFocusedWindowAttribute))
                var items: [JSON] = []
                for (i, w) in AXH.elements(v).enumerated() {
                    let (vals, _) = AXH.multi(w, ["AXTitle", "AXSubrole", "AXPosition", "AXSize", "AXMinimized", "AXMain"])
                    var o = JSONObject()
                    o.set("ref", .string("w\(i)"))
                    o.set("title", .from(AXH.string(vals[0])))
                    o.setIfPresent("subrole", AXH.string(vals[1]))
                    if let p = AXH.point(vals[2]), let s = AXH.size(vals[3]) {
                        o.set("frame", frameJSON(CGRect(origin: p, size: s)))
                    }
                    o.set("minimized", .bool(AXH.bool(vals[4]) ?? false))
                    o.set("main", .bool(AXH.bool(vals[5]) ?? false))
                    o.set("focused", .bool(focused.map { CFEqual($0, w) } ?? false))
                    items.append(o.json)
                }
                out.set("source", "ax")
                out.set("windows", .array(items))
                return out.json
            }
            let items = onScreen().filter { $0.pid == app.processIdentifier && $0.layer == 0 }.map(cgJSON)
            out.set("source", "cg")
            out.set("windows", .array(items))
            return out.json
        }
        let items = onScreen().filter { $0.layer == 0 && $0.alpha > 0.01 }.map(cgJSON)
        out.set("source", "cg")
        out.set("windows", .array(items))
        return out.json
    }

    static func cgJSON(_ w: CGWindowInfo) -> JSON {
        let app = NSRunningApplication(processIdentifier: w.pid)
        var o = JSONObject()
        o.set("windowId", .int(Int(w.id)))
        o.set("app", .from(app.map(Apps.name) ?? w.owner))
        o.set("bundleId", .from(app?.bundleIdentifier))
        o.set("pid", .int(Int(w.pid)))
        o.set("title", .from(w.title))
        o.set("frame", frameJSON(w.bounds))
        return o.json
    }
}


/// Who owns the window under a point, and which window it is: what the engine needs to address an action.
enum WindowHit {
    static func at(_ p: CGPoint) -> (pid: pid_t, window: CGWindowID)? {
        // CGWindowListCopyWindowInfo already returns front-to-back, so the first match is what a click would hit.
        let candidates = Windows.onScreen().filter {
            $0.alpha > 0.01 && $0.layer == 0 && $0.bounds.contains(p) && $0.bounds.width > 8 && $0.bounds.height > 8
        }
        // Only a regular app takes a click: helper agents and daemons (the Cua cursor, our own panels) share the point
        // and would swallow it.
        for w in candidates where NSRunningApplication(processIdentifier: w.pid)?.activationPolicy == .regular {
            // The window list is front-to-back but a window can be listed while its app is behind: the accessibility
            // hit test says whether that app really has something at the point.
            let el = AXH.appElement(w.pid)
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(el, Float(p.x), Float(p.y), &hit) == .success, hit != nil { return (w.pid, w.id) }
        }
        return nil
    }
}
