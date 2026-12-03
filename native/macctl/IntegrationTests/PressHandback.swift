// An accessibility client of the test helper's own panel. No system-wide tree or global input.
import ApplicationServices
import Foundation

guard let pid = Int32(CommandLine.arguments.last ?? ""), pid > 0 else { exit(2) }
let helper = AXUIElementCreateApplication(pid)

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func pressReturn(in element: AXUIElement, depth: Int = 0) -> Bool {
    var owner: pid_t = 0
    guard depth < 12, AXUIElementGetPid(element, &owner) == .success, owner == pid else { return false }
    let labels = [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { attribute(element, $0) as? String }
    if attribute(element, kAXRoleAttribute) as? String == kAXButtonRole,
       labels.contains(where: { ["Give control back", "Devolver el control"].contains($0) }) {
        return AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
    }
    let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
    return children.contains { pressReturn(in: $0, depth: depth + 1) }
}

for _ in 0..<40 {
    let windows = attribute(helper, kAXWindowsAttribute) as? [AXUIElement] ?? []
    if windows.contains(where: { pressReturn(in: $0) }) { exit(0) }
    Thread.sleep(forTimeInterval: 0.05)
}
exit(1)
