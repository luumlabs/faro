import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        // Faro's bridge: Capacitor plus the app badge and the launch-notification hand-over (AppDelegate.swift).
        #if DEBUG && targetEnvironment(simulator)
        // Hosted StoreKit tests attach the real bridge after SKTestSession registers its local store.
        // Opening Transaction.updates earlier pins the process to the device sandbox instead.
        if ProcessInfo.processInfo.environment["FARO_STORE_TEST_HOST"] == "1" {
            window?.rootViewController = UIViewController()
        } else {
            window?.rootViewController = FaroBridgeViewController()
        }
        #else
        window?.rootViewController = FaroBridgeViewController()
        #endif
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
