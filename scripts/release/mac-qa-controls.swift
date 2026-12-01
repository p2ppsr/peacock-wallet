import AppKit
import ApplicationServices
import CoreGraphics

enum WitnessError: Int32, Error {
    case unavailable = 1, timeout, press
    case menuBar = 10, menuHeading, menuOpen, menuItem, menuSelection
    case confirmationTitle, confirmationExplanation, laterButton, continueButton, confirmationChoice, dismissal
    case quitTitle, quitExplanation
    case notRegistered, restoreButton, restorePage, backButton, signInPage
}

func attribute(_ node: AXUIElement, _ key: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key, &value) == .success else { return nil }
    return value
}

func locate(_ app: AXUIElement, label: String, roles: Set<String>? = nil) -> AXUIElement? {
    // AppKit modal windows need not be in the application's ordinary children.
    var pending = [app] + (attribute(app, kAXWindowsAttribute as CFString) as? [AXUIElement] ?? [])
    var visited = Set<AXUIElement>()
    while let node = pending.popLast(), visited.count < 1800 {
        guard visited.insert(node).inserted else { continue }
        let role = attribute(node, kAXRoleAttribute as CFString) as? String
        let allowed = roles.map { $0.contains(role ?? "") } ?? true
        let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
        if allowed && names.contains(where: { key in
            let value = attribute(node, key as CFString)
            return value as? String == label || (value as? NSAttributedString)?.string == label
        }) {
            return node
        }
        pending += attribute(node, kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []
    }
    return nil
}

func waitFor(_ app: AXUIElement, _ title: String, roles: Set<String>? = nil,
             alternateRoot: AXUIElement? = nil, failure: WitnessError = .timeout) throws -> AXUIElement {
    let deadline = Date().addingTimeInterval(24)
    repeat {
        if let node = locate(app, label: title, roles: roles)
            ?? alternateRoot.flatMap({ locate($0, label: title, roles: roles) }) { return node }
        Thread.sleep(forTimeInterval: 0.25)
    } while Date() < deadline
    throw failure
}

func childElement(_ node: AXUIElement, _ key: CFString) throws -> AXUIElement {
    guard let element = attribute(node, key), CFGetTypeID(element) == AXUIElementGetTypeID()
    else { throw WitnessError.menuBar }
    return element as! AXUIElement
}

func press(_ element: AXUIElement, failure: WitnessError = .press) throws {
    guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
    else { throw failure }
}

func menuAction(_ app: AXUIElement, action: String) throws {
    let tray = action == "tray-quit"
    // Both menu bars belong to the specific wallet PID. No system process receives actions.
    let bar = try childElement(app, (tray ? kAXExtrasMenuBarAttribute : kAXMenuBarAttribute) as CFString)
    let items = (attribute(bar, kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []).filter {
        attribute($0, kAXRoleAttribute as CFString) as? String == kAXMenuBarItemRole
    }
    let menu: AXUIElement
    if tray {
        guard items.count == 1 else { throw WitnessError.menuHeading }
        menu = items[0]
    } else {
        guard let walletMenu = items.first(where: {
            attribute($0, kAXTitleAttribute as CFString) as? String == "Peacock Wallet"
        }) else { throw WitnessError.menuHeading }
        menu = walletMenu
    }
    let label: String
    switch action {
    case "tray-quit": label = "Quit"
    case "app-quit": label = "Quit Peacock Wallet"
    case "connect": label = "Connect browser apps securely…"
    default: throw WitnessError.unavailable
    }
    if tray {
        var actions: CFArray?
        guard AXUIElementCopyActionNames(menu, &actions) == .success,
              let names = actions as? [String] else { throw WitnessError.menuOpen }
        let open = names.contains(kAXShowMenuAction as String) ? kAXShowMenuAction : kAXPressAction
        guard names.contains(open as String) else { throw WitnessError.menuOpen }
        AXUIElementSetMessagingTimeout(menu, 0.6)
        let result = AXUIElementPerformAction(menu, open as CFString)
        // AppKit can enter menu tracking before the AX request receives a reply.
        guard result == .success || result == .cannotComplete else { throw WitnessError.menuOpen }
    } else {
        try press(menu, failure: .menuOpen)
    }
    let item = try waitFor(menu, label, roles: ["AXMenuItem"], alternateRoot: tray ? app : nil,
                           failure: .menuItem)
    try press(item, failure: .menuSelection)
}

func walletConfirmation(_ app: AXUIElement, proceed: Bool) throws {
    _ = try waitFor(app, "Connect browser apps securely", failure: .confirmationTitle)
    _ = try waitFor(app, "Some browser apps use HTTPS to reach this wallet on your Mac. Continue to let macOS ask an administrator to trust the wallet’s local certificate.", failure: .confirmationExplanation)
    let later = try waitFor(app, "Not now", roles: ["AXButton"], failure: .laterButton)
    let confirm = try waitFor(app, "Continue", roles: ["AXButton"], failure: .continueButton)
    try press(proceed ? confirm : later, failure: .confirmationChoice)
    if !proceed {
        let deadline = Date().addingTimeInterval(10)
        while locate(app, label: "Not now", roles: ["AXButton"]) != nil {
            guard Date() < deadline else { throw WitnessError.dismissal }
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
    guard CommandLine.arguments.count == 3, let pid = pid_t(CommandLine.arguments[2]), pid > 1
    else { throw WitnessError.unavailable }
    guard let running = NSRunningApplication(processIdentifier: pid) else { throw WitnessError.notRegistered }
    if CommandLine.arguments[1] == "quit" {
        guard running.terminate() else { throw WitnessError.unavailable }
        exit(0)
    }
    guard AXIsProcessTrusted() else { exit(77) }
    let app = AXUIElementCreateApplication(pid)
    switch CommandLine.arguments[1] {
    case "connect", "tray-quit", "app-quit":
        if CommandLine.arguments[1] == "connect" { running.activate() }
        try menuAction(app, action: CommandLine.arguments[1])
        exit(0)
    case "confirm", "not-now":
        try walletConfirmation(app, proceed: CommandLine.arguments[1] == "confirm")
        exit(0)
    case "quit-guidance":
        _ = try waitFor(app, "Quitting Peacock Wallet", failure: .quitTitle)
        _ = try waitFor(app, "Finish or cancel the macOS authorization. The wallet will quit when you’re done.", failure: .quitExplanation)
        exit(0)
    case "navigate":
        running.activate()
    default:
        throw WitnessError.unavailable
    }
    let restore = try waitFor(app, "Restore wallet data file", roles: ["AXButton", "AXLink"], failure: .restoreButton)
    try press(restore)
    _ = try waitFor(app, "Restore portable wallet data", failure: .restorePage)
    let back = try waitFor(app, "Back to sign in", roles: ["AXButton", "AXLink"], failure: .backButton)
    try press(back)
    _ = try waitFor(app, "Restore wallet data file", failure: .signInPage)
} catch let error as WitnessError {
    exit(error.rawValue)
} catch {
    exit(1)
}
