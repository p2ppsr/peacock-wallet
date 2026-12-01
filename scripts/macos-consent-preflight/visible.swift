import ApplicationServices
import CoreGraphics
import Foundation

let pid = pid_t(Int32(CommandLine.arguments[1])!)
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let visible = windows.contains { w in
    guard let owner = w[kCGWindowOwnerPID as String] as? Int,
          let layer = w[kCGWindowLayer as String] as? Int,
          let bounds = w[kCGWindowBounds as String] as? [String: Double] else { return false }
    return owner == Int(pid) && layer == 0 && bounds["Width", default: 0] > 240 && bounds["Height", default: 0] > 240
}
print(visible ? "visible" : "hidden")
