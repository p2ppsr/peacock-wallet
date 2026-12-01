import AppKit
import ApplicationServices
import CoreGraphics

enum WitnessError: Error { case unavailable, timeout, press }

func attribute(_ node: AXUIElement, _ key: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key, &value) == .success else { return nil }
    return value
}

func locate(_ app: AXUIElement, label: String, roles: Set<String>? = nil) -> AXUIElement? {
    var pending = [app]
    var visited = Set<AXUIElement>()
    while let node = pending.popLast(), visited.count < 1800 {
        guard visited.insert(node).inserted else { continue }
        let role = attribute(node, kAXRoleAttribute as CFString) as? String
        let allowed = roles.map { $0.contains(role ?? "") } ?? true
        let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
        if allowed && names.contains(where: { attribute(node, $0 as CFString) as? String == label }) {
            return node
        }
        pending += attribute(node, kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []
    }
    return nil
}

func waitFor(_ app: AXUIElement, _ title: String, roles: Set<String>? = nil) throws -> AXUIElement {
    let deadline = Date().addingTimeInterval(24)
    repeat {
        if let node = locate(app, label: title, roles: roles) { return node }
        Thread.sleep(forTimeInterval: 0.25)
    } while Date() < deadline
    throw WitnessError.timeout
}

func childElement(_ node: AXUIElement, _ key: CFString) throws -> AXUIElement {
    guard let element = attribute(node, key), CFGetTypeID(element) == AXUIElementGetTypeID()
    else { throw WitnessError.unavailable }
    return element as! AXUIElement
}

func press(_ element: AXUIElement) throws {
    guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
    else { throw WitnessError.press }
}

func report(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}
func menuAction(_ app: AXUIElement, tray: Bool, quit: Bool = false) throws {
    // Both menu bars belong to the specific wallet PID. No system process receives actions.
    let bar = try childElement(app, (tray ? kAXExtrasMenuBarAttribute : kAXMenuBarAttribute) as CFString)
    let items = (attribute(bar, kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []).filter {
        attribute($0, kAXRoleAttribute as CFString) as? String == kAXMenuBarItemRole
    }
    let menu: AXUIElement
    if tray {
        guard items.count == 1 else { throw WitnessError.unavailable }
        menu = items[0]
    } else {
        guard let walletMenu = items.first(where: {
            attribute($0, kAXTitleAttribute as CFString) as? String == "Peacock Wallet"
        }) else { throw WitnessError.unavailable }
        menu = walletMenu
    }
    let target = tray ? "Quit" : (quit ? "Quit Peacock Wallet" : "Connect browser apps securely…")
    report("Selected wallet menu bar for " + target)
    if tray {
        var available: CFArray?
        let namesResult = AXUIElementCopyActionNames(menu, &available)
        let names = (available as? [String]) ?? []
        let role = attribute(menu, kAXRoleAttribute as CFString) as? String ?? "unavailable"
        report("Wallet status item role=" + role + ", actions=" + names.joined(separator: ",") + ", query=" + String(namesResult.rawValue))
        let action = names.contains(kAXShowMenuAction as String) ? kAXShowMenuAction : kAXPressAction
        AXUIElementSetMessagingTimeout(menu, 0.6)
        let opened = AXUIElementPerformAction(menu, action as CFString)
        report("Status item opening action " + (action as String) + " returned " + String(opened.rawValue))
        // A status item can enter its nested menu-tracking loop before AX replies.
        // The appearance of its actual Quit child is the decisive observation.
    } else {
        try press(menu)
    }
    let deadline = Date().addingTimeInterval(8)
    repeat {
        if let item = locate(menu, label: target, roles: ["AXMenuItem"]) ?? locate(app, label: target, roles: ["AXMenuItem"]) {
            report("Found wallet menu item: " + target)
            try press(item)
            report("Pressed wallet menu item: " + target)
            return
        }
        Thread.sleep(forTimeInterval: 0.2)
    } while Date() < deadline
    report("Menu lookup failed; selected menu contains About=" + String(locate(menu,label:"About Peacock Wallet") != nil) + " Quit=" + String(locate(menu,label:"Quit Peacock Wallet") != nil))
    throw WitnessError.timeout
}

func walletConfirmation(_ app: AXUIElement, proceed: Bool) throws {
    report("Checking wallet-owned explanation")
    _ = try waitFor(app, "Connect browser apps securely")
    report("Matched wallet confirmation title")
    _ = try waitFor(app, "Some browser apps use HTTPS to reach this wallet on your Mac. Continue to let macOS ask an administrator to trust the wallet’s local certificate.")
    report("Matched wallet confirmation body")
    let later = try waitFor(app, "Not now", roles: ["AXButton"])
    let confirm = try waitFor(app, "Continue", roles: ["AXButton"])
    report("Found both wallet choices")
    try press(proceed ? confirm : later)
    report(proceed ? "Pressed wallet Continue" : "Pressed wallet Not now")
    if !proceed {
        let deadline = Date().addingTimeInterval(10)
        while locate(app, label: "Not now", roles: ["AXButton"]) != nil {
            guard Date() < deadline else { throw WitnessError.timeout }
            Thread.sleep(forTimeInterval: 0.1)
        }
    }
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
    guard AXIsProcessTrusted() else { exit(77) }
    let app = AXUIElementCreateApplication(pid)
    switch CommandLine.arguments[1] {
    case "connect", "tray-quit", "app-quit":
        if CommandLine.arguments[1] == "connect" { running.activate() }
        try menuAction(app, tray: CommandLine.arguments[1] == "tray-quit", quit: CommandLine.arguments[1] == "app-quit")
        exit(0)
    case "confirm", "not-now":
        try walletConfirmation(app, proceed: CommandLine.arguments[1] == "confirm")
        exit(0)
    case "quit-guidance":
        _ = try waitFor(app, "Quitting Peacock Wallet")
        _ = try waitFor(app, "Finish or cancel the macOS authorization. The wallet will quit when you’re done.")
        exit(0)
    case "navigate":
        running.activate()
    default:
        throw WitnessError.unavailable
    }
    for (label, next) in [("Restore wallet data file", "Restore portable wallet data"),
                         ("Back to sign in", "Restore wallet data file")] {
        let control = try waitFor(app, label, roles: ["AXButton", "AXLink"])
        try press(control)
        _ = try waitFor(app, next)
    }
} catch {
    exit(1)
}
