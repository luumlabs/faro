import Foundation
import MacCtlCore

@main
struct MacCtl {
    static func main() {
        let argv = Array(CommandLine.arguments.dropFirst())
        // The resident engine: AppKit's run loop on the main thread, requests over stdin.
        if argv.first == "serve" {
            MainActor.assumeIsolated { Serve.run() }
        }
        Task { @MainActor in await once(argv) }
        dispatchMain()
    }

    /// One command, one JSON object on stdout, exit.
    @MainActor
    static func once(_ argv: [String]) async {
        do {
            let args = try ArgParser.parse(argv, specs: Commands.specs)
            let timeout = try args.double("timeout") ?? Commands.defaultTimeout(args)
            guard timeout > 0 else { throw MacCtlError(ErrorCode.invalidArgument, "--timeout must be > 0") }
            Commands.timeoutSeconds = timeout
            Output.startWatchdog(seconds: timeout)
            let result = try await Commands.run(args)
            Output.success(result)
        } catch let e as MacCtlError {
            Output.fail(e)
        } catch {
            Output.fail(MacCtlError(ErrorCode.internalError, String(describing: error)))
        }
    }
}
