// Test harness only. Never packaged or installed. No GUI, Broker connection,
// permissions, authorization right evaluation or lock/unlock requests.
import Foundation
import FaroLockedUseKit

do {
    let channel = try FaroDesktopChannel(onStop: {})
    func emit<T: Encodable>(_ value: T) {
        FileHandle.standardOutput.write((try! JSONEncoder().encode(value)) + Data([10]))
    }
    emit(channel.endpoint)
    while let line = readLine() {
        if line == "check" {
            do { try channel.validate(); emit(["authorized": true]) }
            catch { emit(["authorized": false]) }
        } else if line == "quit" { break }
    }
    withExtendedLifetime(channel) {}
} catch {
    fputs("Signed peer probe failed: \(error)\n", stderr)
    exit(1)
}
