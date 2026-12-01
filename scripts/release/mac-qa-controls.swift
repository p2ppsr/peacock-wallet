import AppKit
import ApplicationServices

enum WitnessError: Error { case unavailable, timeout, press }

func attribute(_ node: AXUIElement, _ key: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key, &value) == .success else { return nil }
    return value
}

func locate(_ app: AXUIElement, label: String, interactive: Bool) -> AXUIElement? {
    var pending = [app]
    var visited = Set<AXUIElement>()
    while let node = pending.popLast(), visited.count < 1800 {
        guard visited.insert(node).inserted else { continue }
        let role = attribute(node, kAXRoleAttribute as CFString) as? String
        let allowed = !interactive || role == kAXButtonRole || role == "AXLink"
        let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
        if allowed && names.contains(where: { attribute(node, $0 as CFString) as? String == label }) {
            return node
        }
        pending += attribute(node, kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []
    }
    return nil
}

func waitFor(_ app: AXUIElement, _ title: String, interactive: Bool) throws -> AXUIElement {
    let deadline = Date().addingTimeInterval(24)
    repeat {
        if let node = locate(app, label: title, interactive: interactive) { return node }
        Thread.sleep(forTimeInterval: 0.25)
    } while Date() < deadline
    throw WitnessError.timeout
}

do {
    guard CommandLine.arguments.count == 2, let pid = pid_t(CommandLine.arguments[1]), pid > 1 else { throw WitnessError.unavailable }
    guard AXIsProcessTrusted() else { exit(77) }
    let app = AXUIElementCreateApplication(pid)
    NSRunningApplication(processIdentifier: pid)?.activate()
    for (label, next) in [("Restore wallet data file", "Restore portable wallet data"),
                         ("Back to sign in", "Restore wallet data file")] {
        let control = try waitFor(app, label, interactive: true)
        guard AXUIElementPerformAction(control, kAXPressAction as CFString) == .success else { throw WitnessError.press }
        _ = try waitFor(app, next, interactive: false)
    }
} catch {
    exit(1)
}
