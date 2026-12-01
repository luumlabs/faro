/// Active operations keep the session alive, including time spent launching their target app.
public struct ActiveWork {
    private var count = 0
    public init() {}
    public var isIdle: Bool { count == 0 }
    public mutating func begin() { count += 1 }
    public mutating func finish() { count = max(0, count - 1) }
}

/// A foreground pointer event must still reach the app the step targets.
public enum PointOwner {
    public static func matches(owner: Int32?, target: Int32) -> Bool { owner == target }
}

/// Rebuild layout-dependent data when the keyboard input source changes during a resident helper's lifetime.
public struct InputLayoutCache<Value> {
    private var saved: (String, Value)?
    public init() {}
    public mutating func value(for id: String, build: () -> Value) -> Value {
        if let saved, saved.0 == id { return saved.1 }
        let value = build()
        saved = (id, value)
        return value
    }
}
