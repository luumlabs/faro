import Foundation

/// The pill's fade-out takes a moment and takes the pill off the screen only when it ends. An action that begins in
/// that moment (the idle timer fired just before a step arrived, or the agent that waited for its turn woke) must not
/// find the pill «already shown»: it is on its way out, and left alone it ends at nothing for the whole session, with
/// the agent driving the Mac and neither the notice nor «Parar» to be seen. This keeps which fade is the current one.
public struct PillFade: Sendable {
    public enum Ending: Equatable, Sendable {
        /// An action began since this fade started (its own fade-in took over): nothing to do.
        case superseded
        /// Take the pill off the screen.
        case remove
        /// Nothing took it over and the agent is acting, yet the pill ended invisible: show it again.
        case restore
    }

    private var generation = 0
    public private(set) var fadingOut = false

    public init() {}

    /// A fade-out begins; the number identifies it when it ends.
    public mutating func hide() -> Int {
        generation += 1
        fadingOut = true
        return generation
    }

    /// An action begins. True when the pill has to be brought back to full view (it is hidden, or on its way out); a
    /// fade-out still running no longer ends it.
    public mutating func show(visible: Bool) -> Bool {
        generation += 1
        let bring = !visible || fadingOut
        fadingOut = false
        return bring
    }

    /// A fade-out ended.
    public mutating func ended(_ token: Int, acting: Bool) -> Ending {
        guard token == generation else { return .superseded }
        fadingOut = false
        return acting ? .restore : .remove
    }
}
