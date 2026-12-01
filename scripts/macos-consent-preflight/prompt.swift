import AppKit
import ApplicationServices
import CoreGraphics

func attribute(_ item: AXUIElement, _ key: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, key, &value) == .success else { return nil }
    return value
}
func rect(_ item: AXUIElement) -> CGRect? {
    guard let p = attribute(item, kAXPositionAttribute as CFString),
          let s = attribute(item, kAXSizeAttribute as CFString),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else {return nil}
    var origin = CGPoint.zero; var size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &origin), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: origin, size: size)
}
let args = CommandLine.arguments
let snapshot = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
var records: [[String:Any]] = []
for w in snapshot {
    guard let owner = w[kCGWindowOwnerName as String] as? String,
          ["securityagent","authorizationhost","securityagenthelper","securityauthorizationhost","coreauthui"].contains(owner.lowercased()),
          let id = w[kCGWindowNumber as String] as? Int,
          let pid = w[kCGWindowOwnerPID as String] as? Int,
          let b = w[kCGWindowBounds as String] as? [String:Double] else {continue}
    let bounds = CGRect(x:b["X"] ?? 0,y:b["Y"] ?? 0,width:b["Width"] ?? 0,height:b["Height"] ?? 0)
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, 0.3)
    let windows = attribute(app,kAXWindowsAttribute as CFString) as? [AXUIElement] ?? []
    let matched = windows.filter { win in
        guard let r=rect(win) else {return false}
        return abs(r.minX-bounds.minX)<4 && abs(r.minY-bounds.minY)<4 && abs(r.width-bounds.width)<4 && abs(r.height-bounds.height)<4
    }
    var cancel: AXUIElement?
    if matched.count == 1 {
        var queue=matched;var seen=Set<AXUIElement>()
        while !queue.isEmpty && seen.count < 100 {
            let node=queue.removeFirst()
            guard seen.insert(node).inserted else {continue}
            if attribute(node,kAXRoleAttribute as CFString) as? String == kAXButtonRole as String,
               attribute(node,kAXTitleAttribute as CFString) as? String == "Cancel" {cancel=node;break}
            queue += attribute(node,kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []
        }
    }
    records.append(["id":id,"pid":pid,"owner":owner,"layer":w[kCGWindowLayer as String] ?? -1,
                    "width":Int(bounds.width),"height":Int(bounds.height),"alpha":w[kCGWindowAlpha as String] ?? 0,
                    "axWindow":matched.count==1,"cancel":cancel != nil])
    if args.count == 4 && args[1] == "cancel" && args[2] == String(pid) && args[3] == String(id),
       let button=cancel, AXUIElementPerformAction(button,kAXPressAction as CFString) == .success {exit(0)}
}
if args.count == 4 { exit(2) }
print(String(data: try! JSONSerialization.data(withJSONObject: records,options:[.sortedKeys]),encoding:.utf8)!)
