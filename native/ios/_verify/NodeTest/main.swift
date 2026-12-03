import Foundation
import TailscaleKit

@main struct NodeTest {
    static func main() async throws {
        DispatchQueue.global().asyncAfter(deadline: .now() + 12) { fatalError("A node waiter was left suspended") }
        let tempHome = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
        let dir = try TailnetController.stateDirectory().resolvingSymlinksInPath()
        precondition(dir.path.hasPrefix(tempHome.path + "/"), "The test needs an isolated state directory")
        let stage = NodeBarrier.shared
        let first = StartOptions(hostname: "first", verbose: false)
        let second = StartOptions(hostname: "second", verbose: false)
        let controller = TailnetController(emit: { _ in })

        _ = try await controller.start(first)
        await stage.hold("close-first")
        let closing = Task { await controller.stop() }
        await stage.waitForArrival("close-first")
        let restarting = Task { try await controller.start(second) }
        try await Task.sleep(for: .milliseconds(100))
        let duringClose = await controller.current
        precondition(duringClose == .stopped, "Two nodes opened the same state directory")
        await stage.release("close-first")
        await closing.value
        let restarted = try await restarting.value
        precondition(restarted.state == .running && restarted.hostname == second.hostname)
        await controller.stop()

        await stage.hold("handle-first")
        let stale = Task { try await controller.start(first) }
        await stage.waitForArrival("handle-first")
        await controller.stop()
        let replacement = try await controller.start(second)
        await stage.release("handle-first")
        do {
            _ = try await stale.value
            fatalError("An obsolete node took ownership of the replacement")
        } catch FaroTailscaleError.stopped {}
        let final = await controller.current
        precondition(final == replacement && final.state == .running && final.hostname == second.hostname)
        await controller.stop()
        let beforeRemoval = try await controller.start(first)
        precondition(beforeRemoval.state == .running)
        await stage.hold("close-first")
        let logout = Task { await controller.logout() }
        await stage.waitForArrival("close-first")
        do {
            _ = try await controller.start(second)
            fatalError("Reconnect reopened a revoked identity during logout")
        } catch FaroTailscaleError.stopped {}
        await stage.release("close-first")
        await logout.value
        precondition(!FileManager.default.fileExists(atPath: dir.path), "The revoked node key directory survived")
        let pairedAgain = try await controller.start(second)
        precondition(pairedAgain.state == .running && FileManager.default.fileExists(atPath: dir.path))
        await controller.stop()
        print("PASS node lifecycle: serialized close/restart, interrupted handle acquisition, logout and fresh pairing")
    }
}
