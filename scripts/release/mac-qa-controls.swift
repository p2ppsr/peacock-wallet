import AppKit
import ApplicationServices
import CoreGraphics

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

// On a clean hosted login, retain only the IDs of visible system authorization windows.
func consentWindows() -> Set<UInt32> {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    return Set(windows.compactMap { window in
        guard let owner = window[kCGWindowOwnerName as String] as? String,
              ["securityagent", "authorizationhost", "securityagenthelper"].contains(owner.lowercased())
        else { return nil }
        return window[kCGWindowNumber as String] as? UInt32
    })
}

do {
    if CommandLine.arguments == [CommandLine.arguments[0], "consent-windows"] {
        for number in consentWindows().sorted() { print(number) }
        exit(0)
    }
    guard CommandLine.arguments.count == 3, let pid = pid_t(CommandLine.arguments[2]), pid > 1,
          let running = NSRunningApplication(processIdentifier: pid) else { throw WitnessError.unavailable }
    if CommandLine.arguments[1] == "quit" {
        guard running.terminate() else { throw WitnessError.unavailable }
        exit(0)
    }
    guard CommandLine.arguments[1] == "navigate" else { throw WitnessError.unavailable }
    guard AXIsProcessTrusted() else { exit(77) }
    let app = AXUIElementCreateApplication(pid)
    running.activate()
    for (label, next) in [("Restore wallet data file", "Restore portable wallet data"),
                         ("Back to sign in", "Restore wallet data file")] {
        let control = try waitFor(app, label, interactive: true)
        guard AXUIElementPerformAction(control, kAXPressAction as CFString) == .success else { throw WitnessError.press }
        _ = try waitFor(app, next, interactive: false)
    }
} catch {
    exit(1)
}
