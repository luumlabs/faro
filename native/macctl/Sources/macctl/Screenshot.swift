import AppKit
import CoreGraphics
import Darwin
import ImageIO
import MacCtlCore
import ScreenCaptureKit
import UniformTypeIdentifiers

enum Screenshot {
    /// Captures an app's frontmost window (or a display) to PNG.
    /// Image pixel (px, py) maps to screen point (origin.x + px / scale, origin.y + py / scale).
    /// `hiding`: apps left out of a picture of the screen (browsers whose pages could not be read: Commands.screenshot).
    static func capture(out: String, app: NSRunningApplication?, maxWidth: Int, displayIndex: Int?, hiding: [pid_t] = []) async throws -> JSON {
        try Perm.requireScreenRecording()
        try PrivateInput.shared.requirePublicCapture(pid: app?.processIdentifier)
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            throw mapError(error)
        }

        let filter: SCContentFilter
        let rect: CGRect  // global points
        var extra = JSONObject()
        if let app {
            guard let front = Windows.frontWindow(pid: app.processIdentifier) else {
                throw MacCtlError(ErrorCode.noWindow, "\(Apps.name(app)) has no visible window on screen (it may be minimized, hidden, or on another Space)")
            }
            guard let scWindow = content.windows.first(where: { $0.windowID == front.id }) else {
                throw MacCtlError(ErrorCode.noWindow, "window \(front.id) of \(Apps.name(app)) is not capturable")
            }
            filter = SCContentFilter(desktopIndependentWindow: scWindow)
            rect = front.bounds
            extra.set("app", Apps.info(app))
            extra.set("windowId", .int(Int(front.id)))
            extra.set("title", .from(scWindow.title ?? front.title))
        } else {
            let mainID = CGMainDisplayID()
            let displays = content.displays.sorted { a, b in
                if a.displayID == mainID { return true }
                if b.displayID == mainID { return false }
                return CGDisplayBounds(a.displayID).origin.x < CGDisplayBounds(b.displayID).origin.x
            }
            let idx = displayIndex ?? 0
            guard idx >= 0, idx < displays.count else {
                throw MacCtlError(ErrorCode.invalidArgument, "--display \(idx) out of range (\(displays.count) display(s))")
            }
            let display = displays[idx]
            // Denied apps and Faro's own overlay never appear in a capture.
            let me = getpid()
            let denied = content.applications.filter { Safety.deny.isDenied($0.bundleIdentifier) || $0.processID == me || hiding.contains($0.processID) }
            filter = SCContentFilter(display: display, excludingApplications: denied, exceptingWindows: [])
            rect = CGDisplayBounds(display.displayID)
            extra.set("displayId", .int(Int(display.displayID)))
        }

        guard rect.width >= 1, rect.height >= 1 else {
            throw MacCtlError(ErrorCode.noWindow, "capture target has an empty frame")
        }
        // Small enough that no model provider resizes it (MacCtlCore/Capture.swift): its x/y stay true.
        let size = CaptureSize.fit(width: Double(rect.width), height: Double(rect.height), pixelScale: Double(filter.pointPixelScale), maxWidth: maxWidth)
        let cfg = SCStreamConfiguration()
        cfg.width = size.width
        cfg.height = size.height
        cfg.showsCursor = false
        cfg.ignoreShadowsSingleWindow = true
        cfg.captureResolution = .best

        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        } catch {
            throw mapError(error)
        }

        try PrivateInput.shared.requirePublicCapture(pid: app?.processIdentifier)
        let url = URL(fileURLWithPath: (out as NSString).expandingTildeInPath).standardizedFileURL
        let maskedImage = try PrivateInput.shared.masked(image, rect: rect, pid: app?.processIdentifier)
        try writeSecurePNG(maskedImage, to: url)

        var o = JSONObject()
        o.set("path", .string(url.path))
        o.set("width", .int(image.width))
        o.set("height", .int(image.height))
        o.set("scale", .double(round4(Double(image.width) / Double(rect.width))))
        o.set("scaleY", .double(round4(Double(image.height) / Double(rect.height))))
        o.set("origin", ["x": .double(round1(Double(rect.origin.x))), "y": .double(round1(Double(rect.origin.y)))])
        o.set("frame", Windows.frameJSON(rect))
        o.merge(extra.json)
        return o.json
    }

    /// One window by id, including windows covered by others or off the current Space.
    static func captureWindow(id: CGWindowID, rect: CGRect, out: String, maxWidth: Int) async throws -> JSON {
        try Perm.requireScreenRecording()
        try PrivateInput.shared.requirePublicCapture(pid: Windows.all().first(where: { $0.id == id })?.pid)
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        } catch {
            throw mapError(error)
        }
        guard let scWindow = content.windows.first(where: { $0.windowID == id }) else {
            throw MacCtlError(ErrorCode.noWindow, "window \(id) is not capturable")
        }
        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        // Small enough that no model provider resizes it (MacCtlCore/Capture.swift): its x/y stay true.
        let size = CaptureSize.fit(width: Double(rect.width), height: Double(rect.height), pixelScale: Double(filter.pointPixelScale), maxWidth: maxWidth)
        let cfg = SCStreamConfiguration()
        cfg.width = size.width
        cfg.height = size.height
        cfg.showsCursor = false
        cfg.ignoreShadowsSingleWindow = true
        cfg.captureResolution = .best
        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        } catch {
            throw mapError(error)
        }
        try PrivateInput.shared.requirePublicCapture(pid: scWindow.owningApplication?.processID)
        let url = URL(fileURLWithPath: (out as NSString).expandingTildeInPath).standardizedFileURL
        let maskedImage = try PrivateInput.shared.masked(image, rect: rect, pid: scWindow.owningApplication?.processID)
        try writeSecurePNG(maskedImage, to: url)
        var o = JSONObject()
        o.set("path", .string(url.path))
        o.set("width", .int(image.width))
        o.set("height", .int(image.height))
        o.set("scale", .double(round4(Double(image.width) / Double(rect.width))))
        o.set("scaleY", .double(round4(Double(image.height) / Double(rect.height))))
        o.set("origin", ["x": .double(round1(Double(rect.origin.x))), "y": .double(round1(Double(rect.origin.y)))])
        o.set("frame", Windows.frameJSON(rect))
        o.set("title", .from(scWindow.title))
        return o.json
    }

    /// Encodes a screenshot into memory and writes it with O_NOFOLLOW + 0600 permissions inside a 0700 directory.
    private static func writeSecurePNG(_ image: CGImage, to url: URL) throws {
        let dir = url.deletingLastPathComponent()
        do {
            try FileManager.default.createDirectory(
                at: dir,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } catch {
            throw MacCtlError(ErrorCode.invalidArgument, "cannot create directory for \(url.path): \(error.localizedDescription)")
        }
        guard let pngData = CFDataCreateMutable(nil, 0),
              let dest = CGImageDestinationCreateWithData(pngData, UTType.png.identifier as CFString, 1, nil) else {
            throw MacCtlError(ErrorCode.captureFailed, "cannot encode PNG for \(url.path)")
        }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else {
            throw MacCtlError(ErrorCode.captureFailed, "failed to encode PNG at \(url.path)")
        }
        let data = pngData as Data
        let fd = url.path.withCString { cPath in
            Darwin.open(cPath, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0o600)
        }
        guard fd >= 0 else {
            throw MacCtlError(ErrorCode.captureFailed, "cannot safely open \(url.path) (errno \(errno))")
        }
        defer { Darwin.close(fd) }
        _ = Darwin.fchmod(fd, 0o600)
        let writeOK = data.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return true }
            var written = 0
            while written < data.count {
                let n = Darwin.write(fd, base.advanced(by: written), data.count - written)
                if n < 0 {
                    if errno == EINTR { continue }
                    return false
                }
                if n == 0 { return false }
                written += n
            }
            return true
        }
        guard writeOK else {
            throw MacCtlError(ErrorCode.captureFailed, "failed writing PNG to \(url.path)")
        }
    }

    static func mapError(_ error: Error) -> MacCtlError {
        let ns = error as NSError
        if ns.domain == SCStreamErrorDomain, ns.code == SCStreamError.userDeclined.rawValue {
            return MacCtlError(ErrorCode.noScreenRecording, Perm.screenHint)
        }
        if !CGPreflightScreenCaptureAccess() {
            return MacCtlError(ErrorCode.noScreenRecording, Perm.screenHint)
        }
        return MacCtlError(ErrorCode.captureFailed, "screen capture failed: \(ns.localizedDescription) (\(ns.domain) \(ns.code))")
    }
}
