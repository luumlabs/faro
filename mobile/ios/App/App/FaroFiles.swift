// FaroFiles.swift — Capacitor plugin "FaroFiles": keeping a file Faro handed her in the chat.
//
// share({ id, url, authorization, name }) downloads the file with the system (URLSession), straight to a file in the
// app's temporary folder, telling the page how much has come (`progress` events: { id, part } with part 0–1), and then
// opens the share sheet on that file (Save Video, Save to Files, AirDrop…). It resolves with { completed } once the
// sheet is closed. The page's own share (navigator.share) reads the whole file into the web view's memory and copies it
// again to hand it over, which a video of a gigabyte does not survive; and it opens only within ~5 s of a tap. Nothing
// here holds the file in memory, and nothing it carries (the address, her token) is written anywhere.
// ui/src/api/keep-file.ts is the page's side.

import Capacitor
import Foundation
import UIKit

@objc(FaroFilesPlugin)
public class FaroFilesPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FaroFilesPlugin"
    public let jsName = "FaroFiles"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "share", returnType: CAPPluginReturnPromise),
    ]

    public override func load() {
        super.load()
        DispatchQueue.global(qos: .utility).async { Self.sweep() }
    }

    /// Where the files wait for the share sheet: a folder of their own for each, under the app's temporary folder.
    private static var root: URL { FileManager.default.temporaryDirectory.appendingPathComponent("FaroFiles", isDirectory: true) }

    /// How long a kept file stays after its sheet closed (an AirDrop or a save may still be reading it), and the most a
    /// folder left by a crash stays before the next share takes it away.
    private static let linger: TimeInterval = 10 * 60
    private static let leftover: TimeInterval = 60 * 60

    @objc func share(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), url.scheme == "http" || url.scheme == "https" else {
            call.reject("Not a file address.")
            return
        }
        let id = call.getString("id") ?? ""
        let name = Self.fileName(call.getString("name") ?? "")
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        if let authorization = call.getString("authorization"), !authorization.isEmpty {
            request.setValue(authorization, forHTTPHeaderField: "Authorization")
        }
        Self.sweep()
        let folder = Self.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch {
            call.reject("Could not prepare the file.")
            return
        }
        let file = folder.appendingPathComponent(name)
        let pending = PendingShare(call)
        let plugin = WeakPlugin(self)
        let download = Download(destination: file, progress: { part in
            DispatchQueue.main.async { plugin.value?.notifyListeners("progress", data: ["id": id, "part": part]) }
        }, done: { result in
            switch result {
            case .failure:
                try? FileManager.default.removeItem(at: folder)
                pending.reject("Could not fetch the file.")
            case .success(let file):
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { plugin.value?.present(file, folder: folder, pending: pending) }
                }
            }
        })
        // The whole time it takes, as long as bytes keep coming: a minute without one is a failure, never a short file.
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 6 * 60 * 60
        config.urlCache = nil
        let session = URLSession(configuration: config, delegate: download, delegateQueue: nil)
        session.downloadTask(with: request).resume()
    }

    /// The share sheet on the file, over the page (on the iPad, as a popover from the bottom of the screen).
    @MainActor
    private func present(_ file: URL, folder: URL, pending: PendingShare) {
        guard let host = bridge?.viewController else {
            try? FileManager.default.removeItem(at: folder)
            pending.reject("Could not open the share sheet.")
            return
        }
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, completed, _, _ in
            pending.resolve(["completed": completed])
            let delay: TimeInterval = completed ? Self.linger : 5
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delay) {
                try? FileManager.default.removeItem(at: folder)
            }
        }
        if let popover = sheet.popoverPresentationController {
            let view: UIView = bridge?.webView ?? host.view
            popover.sourceView = view
            popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 64, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        var top = host
        while let shown = top.presentedViewController { top = shown }
        top.present(sheet, animated: true)
    }

    /// Her file's name as a name on disk: its last part, without what a path is made of, never empty.
    static func fileName(_ raw: String) -> String {
        let last = raw.split(separator: "/").last.map(String.init) ?? ""
        let clean = last.replacingOccurrences(of: ":", with: "-").trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        return clean.isEmpty ? "archivo" : String(clean.prefix(120))
    }

    /// Folders a crash or a closed app left behind, after a while.
    private static func sweep() {
        let manager = FileManager.default
        guard let folders = try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        for folder in folders {
            let made = (try? folder.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if Date().timeIntervalSince(made) > leftover { try? manager.removeItem(at: folder) }
        }
    }
}

/// One download, to a file: how much has come, and the file once it is all there (only from a 200).
private final class Download: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let destination: URL
    private let progress: (Double) -> Void
    private let done: (Result<URL, Error>) -> Void
    private var kept = false
    private var told = -1

    init(destination: URL, progress: @escaping (Double) -> Void, done: @escaping (Result<URL, Error>) -> Void) {
        self.destination = destination
        self.progress = progress
        self.done = done
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard totalBytesExpectedToWrite > 0 else { return }
        let part = min(1, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite))
        // A hundred steps at most: the page is told when the percent changes.
        let percent = Int(part * 100)
        if percent != told {
            told = percent
            progress(part)
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { return }
        // Moved now: the system deletes it when this returns.
        kept = (try? FileManager.default.moveItem(at: location, to: destination)) != nil
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        session.finishTasksAndInvalidate()
        if error == nil, kept {
            done(.success(destination))
        } else {
            done(.failure(error ?? URLError(.badServerResponse)))
        }
    }
}

/// The plugin, held weakly across the download's threads (it lives as long as the bridge).
private final class WeakPlugin: @unchecked Sendable {
    weak var value: FaroFilesPlugin?

    init(_ value: FaroFilesPlugin) {
        self.value = value
    }
}

/// CAPPluginCall is not Sendable; resolving or rejecting it from any thread is safe (Capacitor hops to the web view).
private struct PendingShare: @unchecked Sendable {
    let call: CAPPluginCall

    init(_ call: CAPPluginCall) {
        self.call = call
    }

    func resolve(_ data: [String: Any]) {
        call.resolve(data)
    }

    func reject(_ message: String) {
        call.reject(message)
    }
}
