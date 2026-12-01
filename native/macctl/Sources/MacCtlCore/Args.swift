import Foundation

/// Which `--options` (take a value) and `--flags` (boolean) a command accepts.
public struct CommandSpec: Sendable {
    public let options: Set<String>
    public let flags: Set<String>
    public init(options: Set<String> = [], flags: Set<String> = []) {
        self.options = options
        self.flags = flags
    }
}

public struct ParsedArgs: Sendable {
    public let command: String
    public let options: [String: String]
    public let flags: Set<String>

    public init(command: String, options: [String: String], flags: Set<String>) {
        self.command = command
        self.options = options
        self.flags = flags
    }

    public func string(_ name: String) -> String? { options[name] }

    public func require(_ name: String) throws -> String {
        guard let v = options[name] else {
            throw MacCtlError(ErrorCode.usage, "\(command): missing required option --\(name)")
        }
        return v
    }

    public func requireNonEmpty(_ name: String) throws -> String {
        let v = try require(name)
        guard !v.trimmingCharacters(in: .whitespaces).isEmpty else {
            throw MacCtlError(ErrorCode.usage, "\(command): --\(name) must not be empty")
        }
        return v
    }

    public func int(_ name: String) throws -> Int? {
        guard let raw = options[name] else { return nil }
        guard let v = Int(raw.trimmingCharacters(in: .whitespaces)) else {
            throw MacCtlError(ErrorCode.invalidArgument, "--\(name) expects an integer, got '\(raw)'")
        }
        return v
    }

    public func double(_ name: String) throws -> Double? {
        guard let raw = options[name] else { return nil }
        guard let v = Double(raw.trimmingCharacters(in: .whitespaces)), v.isFinite else {
            throw MacCtlError(ErrorCode.invalidArgument, "--\(name) expects a number, got '\(raw)'")
        }
        return v
    }

    public func requireDouble(_ name: String) throws -> Double {
        guard let v = try double(name) else {
            throw MacCtlError(ErrorCode.usage, "\(command): missing required option --\(name)")
        }
        return v
    }

    public func flag(_ name: String) -> Bool { flags.contains(name) }
}

public enum ArgParser {
    /// Parses `argv` (without the program name). Options always consume the next argument as
    /// their value (so `--dy -5` and `--text --literal` work); `--name=value` is also accepted.
    public static func parse(_ argv: [String], specs: [String: CommandSpec]) throws -> ParsedArgs {
        guard let first = argv.first else {
            throw MacCtlError(ErrorCode.usage, "missing command. Run `macctl help` for usage.")
        }
        var command = first
        if command == "--help" || command == "-h" { command = "help" }
        if command == "--version" { command = "version" }
        guard let spec = specs[command] else {
            let known = specs.keys.sorted().joined(separator: ", ")
            throw MacCtlError(ErrorCode.usage, "unknown command '\(first)'. Commands: \(known)")
        }

        var options: [String: String] = [:]
        var flags = Set<String>()
        var i = 1
        while i < argv.count {
            let arg = argv[i]
            guard arg.hasPrefix("--"), arg.count > 2 else {
                throw MacCtlError(ErrorCode.usage, "\(command): unexpected argument '\(arg)' (options are --name value)")
            }
            var name = String(arg.dropFirst(2))
            var inline: String?
            if let eq = name.firstIndex(of: "=") {
                inline = String(name[name.index(after: eq)...])
                name = String(name[..<eq])
            }
            if spec.flags.contains(name) {
                if let inline {
                    switch inline.lowercased() {
                    case "1", "true", "yes", "on": flags.insert(name)
                    case "0", "false", "no", "off": flags.remove(name)
                    default:
                        throw MacCtlError(ErrorCode.invalidArgument, "--\(name) is a boolean flag, got '\(inline)'")
                    }
                } else {
                    flags.insert(name)
                }
            } else if spec.options.contains(name) {
                if let inline {
                    options[name] = inline
                } else {
                    guard i + 1 < argv.count else {
                        throw MacCtlError(ErrorCode.usage, "\(command): --\(name) requires a value")
                    }
                    options[name] = argv[i + 1]
                    i += 1
                }
            } else {
                let accepted = (spec.options.map { "--\($0) <v>" } + spec.flags.map { "--\($0)" }).sorted()
                let hint = accepted.isEmpty ? "it takes no options" : "accepted: " + accepted.joined(separator: " ")
                throw MacCtlError(ErrorCode.usage, "\(command): unknown option --\(name) (\(hint))")
            }
            i += 1
        }
        return ParsedArgs(command: command, options: options, flags: flags)
    }
}
