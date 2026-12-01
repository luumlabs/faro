// SPDX-License-Identifier: AGPL-3.0-only
// With the additional terms under section 7 of the license in NOTICE.md, at the root of the repository.
import UIKit
import Capacitor
import UserNotifications
import WebKit

private final class FaroLaunchCover: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?
    private let cover: UIView
    private let retry = UIButton(type: .system)
    private static let channel = "faroFirstFrame"
    #if DEBUG
    private let startedAt = ProcessInfo.processInfo.systemUptime
    #endif

    static func show(in webView: WKWebView) {
        guard let cover = UIStoryboard(name: "LaunchScreen", bundle: .main)
            .instantiateInitialViewController()?.view else { return }
        let handler = FaroLaunchCover(webView: webView, cover: cover)
        let content = webView.configuration.userContentController
        content.add(handler, contentWorld: .defaultClient, name: channel)
        // Wait for a painted React tree, including its error or loading screen. The
        // document itself can finish loading before the first screen is available.
        let script = """
        const root = document.getElementById('root')
        if (root) {
            const painted = () => requestAnimationFrame(() => requestAnimationFrame(() =>
                window.webkit?.messageHandlers?.faroFirstFrame?.postMessage(true)))
            if (root.firstElementChild) painted()
            else {
                const observer = new MutationObserver(() => {
                    if (!root.firstElementChild) return
                    observer.disconnect()
                    painted()
                })
                observer.observe(root, {childList: true})
            }
        }
        """
        content.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd,
                                           forMainFrameOnly: true, in: .defaultClient))
        handler.offerRetryIfWaiting()
    }

    private init(webView: WKWebView, cover: UIView) {
        self.webView = webView
        self.cover = cover
        super.init()
        cover.frame = webView.bounds
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.addSubview(cover)
        retry.setTitle(NSLocalizedString("Volver a cargar Faro", comment: "Retry a slow first launch"), for: .normal)
        retry.tintColor = .label
        retry.isHidden = true
        retry.translatesAutoresizingMaskIntoConstraints = false
        cover.addSubview(retry)
        NSLayoutConstraint.activate([
            retry.centerXAnchor.constraint(equalTo: cover.centerXAnchor),
            retry.centerYAnchor.constraint(equalTo: cover.centerYAnchor, constant: 100)
        ])
        retry.addTarget(self, action: #selector(reload), for: .touchUpInside)
    }

    private func offerRetryIfWaiting() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            self?.retry.isHidden = false
        }
    }

    @objc private func reload() {
        retry.isHidden = true
        webView?.reload()
        offerRetryIfWaiting()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        guard frame.isMainFrame, frame.securityOrigin.protocol == "capacitor", frame.securityOrigin.host == "localhost" else { return }
        #if DEBUG
        NSLog("Faro first screen painted after %d ms", Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1000))
        #endif
        cover.removeFromSuperview()
        userContentController.removeScriptMessageHandler(forName: Self.channel, contentWorld: .defaultClient)
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    /// A few seconds of life after Faro leaves the screen (see sceneDidEnterBackground).
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var backgroundDeadline: DispatchWorkItem?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // iOS hands the tap that launched Faro to whoever is the notification delegate when launch ends, but the
        // Capacitor bridge (and its notification router) only exists once the scene connects. Faro's delegate holds
        // that tap until then, so a tapped notice opens the right screen even from a cold start; a question's
        // buttons it answers itself, even when no scene ever connects (FaroNotices.swift).
        UNUserNotificationCenter.current().delegate = FaroNotificationDelegate.shared
        // The background refresh of notices must be registered before launch ends.
        FaroBackground.shared.register()
        // The web view's disk cache: older versions let the Mac's pictures stay there past a deleted chat (the Mac
        // now says no-store). Only that cache; what the page keeps of its own stays.
        let cacheMigration = "faro.clearedLegacyMediaDiskCache.v1"
        if !UserDefaults.standard.bool(forKey: cacheMigration) {
            WKWebsiteDataStore.default().removeData(ofTypes: [WKWebsiteDataTypeDiskCache], modifiedSince: .distantPast) {
                UserDefaults.standard.set(true, forKey: cacheMigration)
            }
        }
        clearStaleLaunchScreenCache()

        // With scenes, UIKit no longer calls the app-delegate background/foreground methods: observe the scene.
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(sceneDidEnterBackground), name: UIScene.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(sceneWillEnterForeground), name: UIScene.willEnterForegroundNotification, object: nil)
        return true
    }

    /// While Faro is suspended nothing reaches it (without push). Asking iOS for the usual grace period keeps the
    /// socket to the Mac open a little longer, so an answer or an approval that arrives right after the person locks
    /// the phone still becomes a notification; after that, the background refresh (FaroNotices.swift) takes over.
    @objc private func sceneDidEnterBackground() {
        FaroBackground.shared.schedule()
        endBackgroundTask()
        var taskId: UIBackgroundTaskIdentifier = .invalid
        taskId = UIApplication.shared.beginBackgroundTask(withName: "faro.notices") { [weak self] in
            if self?.backgroundTask == taskId { self?.endBackgroundTask() }
        }
        guard taskId != .invalid else { return }
        backgroundTask = taskId
        // Give an in-flight answer a short window to arrive. Release the assertion
        // ourselves even if the user stays away and UIKit has not called expiration.
        let deadline = DispatchWorkItem { [weak self] in
            if self?.backgroundTask == taskId { self?.endBackgroundTask() }
        }
        backgroundDeadline = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + 20, execute: deadline)
    }

    @objc private func sceneWillEnterForeground() {
        endBackgroundTask()
    }

    private func endBackgroundTask() {
        backgroundDeadline?.cancel()
        backgroundDeadline = nil
        let taskId = backgroundTask
        guard taskId != .invalid else { return }
        backgroundTask = .invalid
        UIApplication.shared.endBackgroundTask(taskId)
    }

    /// iOS caches rendered LaunchScreen snapshots inside the app's own Library/SplashBoard folder across updates,
    /// which can briefly flash an older launch mark after reinstalling. Purge only that snapshot folder when the
    /// bundle version changes so SpringBoard regenerates it from the current storyboard and asset catalog.
    private func clearStaleLaunchScreenCache() {
        let key = "faro.splashBundleVersion"
        let current = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
        guard !current.isEmpty, UserDefaults.standard.string(forKey: key) != current else { return }
        let splashDir = (NSHomeDirectory() as NSString).appendingPathComponent("Library/SplashBoard")
        try? FileManager.default.removeItem(atPath: splashDir)
        UserDefaults.standard.set(current, forKey: key)
    }

    // Push (only in builds with FaroPush = YES and a paid account): the token goes to the Mac through the web view.
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        FaroPush.registered(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        FaroPush.failed(error)
    }

    /// A silent push: what was read on another device leaves this lock screen.
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any], fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        Task {
            let done = await FaroPush.background(userInfo)
            completionHandler(done ? .newData : .noData)
        }
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

/// Which bundled file answers a capacitor://localhost request: files by their path, anything without an extension
/// (the start URL, app routes) by index.html. Capacitor's own router asks `URL(fileURLWithPath:)` for the extension,
/// and on iOS 27 the start URL's empty path no longer comes back extension-less: it was served as the `public`
/// folder itself, and Faro opened to a blank screen.
struct FaroRouter: Router {
    var basePath = ""
    func route(for path: String) -> String {
        (path as NSString).pathExtension.isEmpty ? basePath + "/index.html" : basePath + path
    }
}

/// The bridge with Faro's own small native pieces: the app badge, notices outside the app (FaroNotices.swift), the
/// launch tap handed to the router, the file router above, the keyboard told to the page, the status-bar tap, the
/// haptics (FaroHapticsPlugin below) and keeping the files Faro hands her (FaroFiles.swift).
class FaroBridgeViewController: CAPBridgeViewController {
    private var bootCookies = false
    private var bootHTTP = false

    override open func webViewConfiguration(for config: InstanceConfiguration) -> WKWebViewConfiguration {
        bootCookies = config.getPluginConfig("CapacitorCookies").getBoolean("enabled", false)
        bootHTTP = config.getPluginConfig("CapacitorHttp").getBoolean("enabled", false)
        return super.webViewConfiguration(for: config)
    }

    override open func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        // Capacitor 8 asks these two read-only configuration questions with synchronous
        // JavaScript dialogs before parsing the page. Answer from the very same native
        // configuration. Restore the system dialog after the bridge has read them.
        let script = """
        (() => {
          if (location.protocol !== 'capacitor:' || location.hostname !== 'localhost') return
          const flags = new Map([
            ['{"type":"CapacitorCookies.isEnabled"}', '\(bootCookies)'],
            ['{"type":"CapacitorHttp"}', '\(bootHTTP)'],
          ])
          const original = window.prompt
          const restore = () => { if (window.prompt === configPrompt) window.prompt = original }
          function configPrompt(message) {
            if (!flags.has(message)) return Reflect.apply(original, this, arguments)
            const result = flags.get(message)
            flags.delete(message)
            performance.mark('faro.bridge.config')
            if (flags.size === 0) restore()
            return result
          }
          window.prompt = configPrompt
          document.addEventListener('DOMContentLoaded', restore, {once: true})
        })()
        """
        configuration.userContentController.addUserScript(WKUserScript(
            source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true
        ))
        return super.webView(with: frame, configuration: configuration)
    }

    /// What the keyboard covered when the page was last told (points), so a frame that changes nothing is not sent.
    private var keyboardCover: CGFloat = -1
    private var keyboardWatch: [NSObjectProtocol] = []
    /// Holds the document at its origin (see pinDocument).
    private var documentPin: NSKeyValueObservation?
    /// iOS's tap on the status bar (see listenForStatusBarTap).
    private let statusTap = UIScrollView()
    private let statusTapDelegate = StatusBarTap()

    override open func router() -> Router {
        FaroRouter()
    }

    deinit {
        keyboardWatch.forEach(NotificationCenter.default.removeObserver)
    }

    override open func capacitorDidLoad() {
        super.capacitorDidLoad()
        // The page draws its own bars. iOS 26+ otherwise lays a soft blur over the web view's top and bottom edges,
        // which showed as a grey smudge behind the status bar.
        if #available(iOS 26.0, *), let scrollView = webView?.scrollView {
            scrollView.topEdgeEffect.isHidden = true
            scrollView.bottomEdgeEffect.isHidden = true
        }
        // An app, not a page: the document itself never scrolls, bounces, zooms or pans sideways — only the
        // screens' own panes scroll inside it (each with its native momentum and bounce) — and a long press
        // never opens a link preview.
        if let webView = webView {
            let scrollView = webView.scrollView
            scrollView.isScrollEnabled = false
            scrollView.bounces = false
            scrollView.alwaysBounceVertical = false
            scrollView.alwaysBounceHorizontal = false
            scrollView.contentInsetAdjustmentBehavior = .never
            scrollView.pinchGestureRecognizer?.isEnabled = false
            webView.allowsLinkPreview = false
            // The paper behind the page follows the system until the page paints (no white flash at night): the
            // launch screen's own color (Assets.xcassets/Paper), so launch, shell and page are one sheet.
            let paper = UIColor(named: "Paper") ?? UIColor { traits in
                traits.userInterfaceStyle == .dark
                    ? UIColor(red: 0x0B / 255, green: 0x0C / 255, blue: 0x0D / 255, alpha: 1)
                    : UIColor(red: 0xFA / 255, green: 0xF9 / 255, blue: 0xF6 / 255, alpha: 1)
            }
            view.backgroundColor = paper
            webView.backgroundColor = paper
            scrollView.backgroundColor = paper
            FaroLaunchCover.show(in: webView)
            pinDocument(scrollView)
            listenForStatusBarTap(scrollView)
        }
        watchKeyboard()
        watchSceneLifecycle()
        bridge?.registerPluginInstance(FaroBadgePlugin())
        bridge?.registerPluginInstance(FaroNoticesPlugin())
        bridge?.registerPluginInstance(FaroHapticsPlugin())
        bridge?.registerPluginInstance(FaroFilesPlugin())
        bridge?.registerPluginInstance(FaroStorePlugin())
        // Faro's delegate stays in front of Capacitor's router and hands it what waited (FaroNotices.swift).
        FaroNotificationDelegate.shared.attach(router: bridge?.notificationRouter)
    }

    // MARK: The keyboard, told to the page

    /// The web view keeps its size when the keyboard comes up (Keyboard.resize = none, capacitor.config): resizing it
    /// happened in one frame, after the keyboard had landed. Instead the page is told, the moment iOS decides it, how
    /// much of it the keyboard will cover and on which curve, and rides it in CSS (ui/src/api/keyboard.ts):
    /// `faro:keyboard` with `{ h, d, curve }` (points, seconds, UIView.AnimationCurve). A change of frame counts too:
    /// the predictive bar, the emoji keyboard, dictation, a hardware keyboard's bar.
    private func watchKeyboard() {
        let center = NotificationCenter.default
        for name in [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification] {
            keyboardWatch.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated { self?.keyboardWillMove(note) }
            })
        }
    }

    /// Tells the page synchronously as the scene enters background or foreground so
    /// unsent drafts flush immediately and «Faro conectándose…» paints before frame 1.
    private func watchSceneLifecycle() {
        let center = NotificationCenter.default
        keyboardWatch.append(center.addObserver(forName: UIScene.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('faro:scene',{detail:{foreground:false}}))", completionHandler: nil)
            }
        })
        keyboardWatch.append(center.addObserver(forName: UIScene.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('faro:scene',{detail:{foreground:true}}))", completionHandler: nil)
            }
        })
    }

    private func keyboardWillMove(_ note: Notification) {
        guard let webView = webView, let info = note.userInfo else { return }
        let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
        let curve = (info[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.intValue ?? 7
        var cover: CGFloat = 0
        if note.name != UIResponder.keyboardWillHideNotification,
           let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue,
           end.width > 0, end.height > 0,
           let window = webView.window, let screen = window.windowScene?.screen,
           FaroKeyboard.isDocked(end, window: window.convert(window.bounds, to: screen.coordinateSpace)) {
            // The end frame is in the screen's space; what counts is the part of the web view under it. A floating
            // or undocked keyboard covers nothing (FaroKeyboard.isDocked), so it leaves `cover` at 0.
            let frame = webView.convert(end, from: screen.coordinateSpace)
            let bounds = webView.bounds
            cover = max(0, min(bounds.height, frame.height, bounds.maxY - frame.minY)).rounded()
        }
        guard cover != keyboardCover else { return }
        keyboardCover = cover
        let js = "window.dispatchEvent(new CustomEvent('faro:keyboard',{detail:{h:\(Int(cover)),d:\(duration),curve:\(curve)}}))"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    /// The document never moves: WebKit may still try to scroll it to reveal a focused field (it doesn't know the
    /// page rides the keyboard). Any such offset is put back at once.
    private func pinDocument(_ scrollView: UIScrollView) {
        documentPin = scrollView.observe(\.contentOffset, options: [.new]) { scrollView, _ in
            MainActor.assumeIsolated {
                if scrollView.contentOffset != .zero { scrollView.contentOffset = .zero }
            }
        }
    }

    // MARK: The status-bar tap

    /// A tap on the clock scrolls the place on screen to its top, as in every iOS app. iOS sends that tap to a
    /// scroll view with `scrollsToTop`; the document's own never scrolls, and each pane of the page is WebKit's. So
    /// the document's is switched off and a 1 pt, invisible scroll view across the top takes the tap, declines it
    /// and tells the page (`faro:statusTap`), which scrolls its visible pane (ui/src/api/status-tap.ts).
    private func listenForStatusBarTap(_ document: UIScrollView) {
        document.scrollsToTop = false
        statusTap.frame = CGRect(x: 0, y: 0, width: view.bounds.width, height: 1)
        statusTap.autoresizingMask = [.flexibleWidth]
        statusTap.contentSize = CGSize(width: 1, height: 3)
        statusTap.contentOffset = CGPoint(x: 0, y: 1)
        statusTap.scrollsToTop = true
        statusTap.showsVerticalScrollIndicator = false
        statusTap.showsHorizontalScrollIndicator = false
        statusTap.backgroundColor = .clear
        statusTap.isAccessibilityElement = false
        statusTap.accessibilityElementsHidden = true
        statusTapDelegate.onTap = { [weak self] in
            self?.webView?.evaluateJavaScript("window.dispatchEvent(new Event('faro:statusTap'))", completionHandler: nil)
        }
        statusTap.delegate = statusTapDelegate
        view.addSubview(statusTap)
    }
}

/// Declines the status bar's scroll to the top (the page does its own) and reports it.
final class StatusBarTap: NSObject, UIScrollViewDelegate {
    var onTap: (() -> Void)?

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        onTap?()
        return false
    }
}

/// `FaroHaptics`: the Taptic Engine kept warm, with the range Capacitor's plugin lacks. Its generators live as long
/// as the app and are prepared again after each use, so the first tap after a pause isn't late; `impact` takes the
/// soft and rigid styles and an intensity; `pulse` is Faro's own characteristic, two soft taps 140 ms apart
/// (intensity .5 then .35), for the two moments that mean «Faro did it». ui/src/api/platform.ts `haptic()` routes
/// here and falls back to Capacitor's Haptics on a build without it (and holds the pulse's throttle).
@objc(FaroHapticsPlugin)
public class FaroHapticsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FaroHapticsPlugin"
    public let jsName = "FaroHaptics"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "prepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "impact", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "selection", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "notify", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pulse", returnType: CAPPluginReturnPromise),
    ]

    private var impacts: [UIImpactFeedbackGenerator.FeedbackStyle: UIImpactFeedbackGenerator] = [:]
    private var selector: UISelectionFeedbackGenerator?
    private var notifier: UINotificationFeedbackGenerator?

    override public func load() {
        DispatchQueue.main.async { self.warm() }
    }

    /// The view the generators belong to (the page); feedback plays where it is.
    private var host: UIView? { bridge?.webView }

    private func impactGenerator(_ style: UIImpactFeedbackGenerator.FeedbackStyle) -> UIImpactFeedbackGenerator? {
        if let kept = impacts[style] { return kept }
        guard let host = host else { return nil }
        let made = UIImpactFeedbackGenerator(style: style, view: host)
        impacts[style] = made
        return made
    }

    private func selectionGenerator() -> UISelectionFeedbackGenerator? {
        if selector == nil, let host = host { selector = UISelectionFeedbackGenerator(view: host) }
        return selector
    }

    private func notificationGenerator() -> UINotificationFeedbackGenerator? {
        if notifier == nil, let host = host { notifier = UINotificationFeedbackGenerator(view: host) }
        return notifier
    }

    /// The taps Faro uses most, ready before the finger lands.
    private func warm() {
        impactGenerator(.soft)?.prepare()
        impactGenerator(.light)?.prepare()
        selectionGenerator()?.prepare()
    }

    private static func style(_ name: String?) -> UIImpactFeedbackGenerator.FeedbackStyle {
        switch name {
        case "soft": return .soft
        case "medium": return .medium
        case "rigid": return .rigid
        case "heavy": return .heavy
        default: return .light
        }
    }

    @objc func prepare(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.warm()
            call.resolve()
        }
    }

    @objc func impact(_ call: CAPPluginCall) {
        let style = Self.style(call.getString("style"))
        let intensity = CGFloat(min(1, max(0, call.getDouble("intensity") ?? 1)))
        DispatchQueue.main.async {
            if let generator = self.impactGenerator(style) {
                generator.impactOccurred(intensity: intensity)
                generator.prepare()
            }
            call.resolve()
        }
    }

    @objc func selection(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let generator = self.selectionGenerator() {
                generator.selectionChanged()
                generator.prepare()
            }
            call.resolve()
        }
    }

    @objc func notify(_ call: CAPPluginCall) {
        let type: UINotificationFeedbackGenerator.FeedbackType
        switch call.getString("type") {
        case "warning": type = .warning
        case "error": type = .error
        default: type = .success
        }
        DispatchQueue.main.async {
            if let generator = self.notificationGenerator() {
                generator.notificationOccurred(type)
                generator.prepare()
            }
            call.resolve()
        }
    }

    @objc func pulse(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard UIApplication.shared.applicationState == .active, let generator = self.impactGenerator(.soft) else {
                call.resolve()
                return
            }
            generator.impactOccurred(intensity: 0.5)
            generator.prepare()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) {
                generator.impactOccurred(intensity: 0.35)
                generator.prepare()
            }
            call.resolve()
        }
    }
}

/// `FaroBadge.set({ count })`: the number on Faro's icon (pending approvals plus notices nobody has seen).
/// The local-notifications plugin can only clear it; without push, the app sets it whenever it runs.
@objc(FaroBadgePlugin)
public class FaroBadgePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FaroBadgePlugin"
    public let jsName = "FaroBadge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise)
    ]

    @objc func set(_ call: CAPPluginCall) {
        let count = max(0, min(call.getInt("count") ?? 0, 999))
        UNUserNotificationCenter.current().setBadgeCount(count) { error in
            if let error = error {
                call.reject(error.localizedDescription)
            } else {
                call.resolve()
            }
        }
    }
}
