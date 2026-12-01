import Foundation

/// The native lock subsystem does not depend on OCU's computer-use engine.
public enum ComputerUseError: Error, LocalizedError {
    case stateUnavailable(String)
    case message(String)
    public var errorDescription: String? {
        switch self { case .stateUnavailable(let description), .message(let description): return description }
    }
}
