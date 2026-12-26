import AppKit
import ApplicationServices

// Resolve controls within the selected CorelDRAW process. Pointer events use current AX bounds.
final class CorelAccessibility {
    let app: AXUIElement
    let deadline: Date
    var runWasPressed = false
    var responseReceived = false
    private(set) var dismissalError: String?
    let started = Date()
    // Elapsed milliseconds at each bridge phase, returned with the result for profiling.
    var timings: [[String: Any]] = []

    init(pid: pid_t, timeout: Double) {
        app = AXUIElementCreateApplication(pid)
        deadline = Date().addingTimeInterval(timeout)
        AXUIElementSetMessagingTimeout(app, 2)
    }

    func mark(_ phase: String) {
        timings.append(["phase": phase, "ms": Int(Date().timeIntervalSince(started) * 1000)])
    }

    // One Accessibility round trip for several attributes. Each AX call is an IPC
    // message to CorelDRAW, so batching is the main cost saving in tree walks.
    func values(_ element: AXUIElement, _ names: [String]) -> [CFTypeRef?] {
        var result: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &result) == .success,
              let array = result as? [CFTypeRef], array.count == names.count else {
            return names.map { attribute(element, $0) }
        }
        // Missing attributes come back as AXValue errors; treat them as absent.
        return array.map { value in
            if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError { return nil }
            return value
        }
    }

    func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value
    }

    func string(_ element: AXUIElement, _ name: String) -> String {
        attribute(element, name) as? String ?? ""
    }

    func children(_ element: AXUIElement) -> [AXUIElement] {
        attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
    }

    func walk(_ root: AXUIElement, depth: Int = 0, budget: inout Int) -> [AXUIElement] {
        var found: [AXUIElement] = []
        _ = visit(root, depth: depth, budget: &budget) { found.append($0); return false }
        return found
    }

    // Depth-first walk that stops as soon as visitor returns true.
    func visit(_ root: AXUIElement, depth: Int = 0, budget: inout Int, _ visitor: (AXUIElement) -> Bool) -> AXUIElement? {
        guard depth < 30, budget > 0, Date() < deadline else { return nil }
        budget -= 1
        if visitor(root) { return root }
        let fetched = values(root, [kAXRoleAttribute, kAXChildrenAttribute])
        if fetched[0] as? String == "AXWebArea" { return nil }
        for child in fetched[1] as? [AXUIElement] ?? [] {
            if let hit = visit(child, depth: depth + 1, budget: &budget, visitor) { return hit }
        }
        return nil
    }

    func elements(_ root: AXUIElement? = nil) -> [AXUIElement] {
        var budget = 4000
        return walk(root ?? app, budget: &budget)
    }

    func first(in root: AXUIElement? = nil, skippingRoot: Bool = false, where predicate: (AXUIElement) -> Bool) -> AXUIElement? {
        var budget = 4000
        let start = root ?? app
        return visit(start, budget: &budget) { element in
            if skippingRoot && CFEqual(element, start) { return false }
            return predicate(element)
        }
    }

    func label(_ element: AXUIElement) -> String {
        let fetched = values(element, [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXValueAttribute, kAXRoleAttribute])
        let own = fetched.prefix(4).compactMap { $0 as? String }.filter { !$0.isEmpty }.joined(separator: " | ")
        if !own.isEmpty { return own }
        if let role = fetched[4] as? String, [kAXRowRole, kAXCellRole].contains(role) {
            return elements(element).dropFirst().compactMap { child -> String? in
                let pair = values(child, [kAXRoleAttribute, kAXValueAttribute])
                guard pair[0] as? String == kAXStaticTextRole, let text = pair[1] as? String, !text.isEmpty else { return nil }
                return text
            }.joined(separator: " | ")
        }
        return ""
    }

    func find(_ predicate: (AXUIElement) -> Bool) -> AXUIElement? { first(where: predicate) }

    func wait(_ description: String, _ predicate: () -> AXUIElement?) throws -> AXUIElement {
        while Date() < deadline {
            if let element = predicate() { return element }
            RunLoop.current.run(until: Date().addingTimeInterval(0.12))
        }
        let suffix = runWasPressed ? " Script may already have changed the document; inspect before retrying." : " Script was not run."
        throw BridgeError("Timed out waiting for \(description).\(suffix)")
    }

    func press(_ element: AXUIElement) throws {
        guard (attribute(element, kAXEnabledAttribute) as? Bool) != false else {
            throw BridgeError("CorelDRAW control is disabled: \(label(element))")
        }
        if ProcessInfo.processInfo.environment["CORELDRAW_DEBUG"] == "1" {
            FileHandle.standardError.write(Data("Press \(label(element)) [\(string(element, kAXIdentifierAttribute))]\n".utf8))
        }
        let error = AXUIElementPerformAction(element, kAXPressAction as CFString)
        guard error == .success else { throw BridgeError("Cannot press \(label(element)) (Accessibility \(error.rawValue))") }
    }

    func debug(_ message: String, element: AXUIElement? = nil) {
        guard ProcessInfo.processInfo.environment["CORELDRAW_DEBUG"] == "1" else { return }
        var details = message
        if let element = element {
            var names: CFArray?
            AXUIElementCopyActionNames(element, &names)
            details += " label=\(label(element)) role=\(string(element, kAXRoleAttribute)) actions=\(names as? [String] ?? [])"
            for name in [kAXPositionAttribute, kAXSizeAttribute, kAXSelectedAttribute] {
                details += " \(name)=\(String(describing: attribute(element, name)))"
            }
        }
        FileHandle.standardError.write(Data((details + "\n").utf8))
    }

    func set(_ element: AXUIElement, _ name: String, _ value: CFTypeRef) throws {
        let error = AXUIElementSetAttributeValue(element, name as CFString, value)
        guard error == .success else { throw BridgeError("Cannot set \(name) (Accessibility \(error.rawValue))") }
    }

    func scriptClickPoint(_ element: AXUIElement) throws -> CGPoint {
        guard let position = attribute(element, kAXPositionAttribute),
              let size = attribute(element, kAXSizeAttribute) else { throw BridgeError("Script row has no accessible bounds") }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions), dimensions.width > 0, dimensions.height > 0 else {
            throw BridgeError("Script row has invalid bounds")
        }
        point.x += min(dimensions.width / 2, 120)
        point.y += dimensions.height / 2
        return point
    }

    func window(of element: AXUIElement) -> AXUIElement? {
        if string(element, kAXRoleAttribute) == kAXWindowRole { return element }
        return attribute(element, kAXWindowAttribute).map { $0 as! AXUIElement }
    }

    func globalHit(at point: CGPoint) -> AXUIElement? {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success else { return nil }
        return hit
    }

    func inspectorReadiness() -> [String: Any] {
        var pid: pid_t = 0
        guard AXUIElementGetPid(app, &pid) == .success else { return inspectorStatus("unavailable") }
        let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let focused = attribute(app, kAXFocusedWindowAttribute).map { $0 as! AXUIElement }
            ?? attribute(app, kAXMainWindowAttribute).map { $0 as! AXUIElement }
        let roots = (focused.map { [$0] } ?? []) + windows.filter { window in
            focused.map { !CFEqual($0, window) } ?? true
        }
        func isModal(_ element: AXUIElement) -> Bool {
            let role = string(element, kAXRoleAttribute)
            return [kAXSheetRole, "AXDialog"].contains(role) ||
                (role == kAXWindowRole && attribute(element, kAXModalAttribute) as? Bool == true)
        }
        if roots.prefix(16).contains(where: isModal) { return inspectorStatus("modalDialog") }

        var script: AXUIElement?
        var section: AXUIElement?
        var modalFound = false
        var budget = 2500
        func scan(_ element: AXUIElement, depth: Int) {
            guard script == nil, !modalFound, depth < 30, budget > 0, Date() < deadline else { return }
            budget -= 1
            let role = string(element, kAXRoleAttribute)
            if role == kAXSheetRole || role == "AXDialog" { modalFound = true; return }
            if role == "AXWebArea" { return }
            if role == kAXRowRole {
                switch label(element) {
                case ManagedScript.name: script = element; return
                case "JavaScript": section = element
                default: break
                }
            }
            for child in children(element) {
                scan(child, depth: depth + 1)
                if script != nil || modalFound || Date() >= deadline { break }
            }
        }
        for root in (roots.isEmpty ? [app] : roots) {
            scan(root, depth: 0)
            if script != nil || modalFound || Date() >= deadline { break }
        }
        if modalFound { return inspectorStatus("modalDialog") }

        let state: String
        if let row = script ?? section, let point = try? scriptClickPoint(row), let intendedWindow = window(of: row),
           let hit = globalHit(at: point) {
            var owner: pid_t = 0
            if AXUIElementGetPid(hit, &owner) == .success {
                if owner != pid { return inspectorStatus("coveredByApplication", appPID: owner) }
                if let hitWindow = window(of: hit), !CFEqual(hitWindow, intendedWindow) {
                    return inspectorStatus("coveredByCorelWindow")
                }
                if let foreground = NSWorkspace.shared.frontmostApplication, foreground.processIdentifier != pid {
                    return inspectorStatus("notFrontmost", appPID: foreground.processIdentifier)
                }
                if script != nil && window(of: hit) != nil && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
                    return inspectorStatus("ready")
                }
            }
            state = script == nil ? "scriptRowNotVisible" : "unavailable"
        } else if script != nil || Date() >= deadline || budget == 0 {
            state = "unavailable"
        } else {
            state = section == nil ? "inspectorNotVisible" : "scriptRowNotVisible"
        }
        return inspectorStatus(state)
    }

    private func inspectorStatus(_ state: String, appPID: pid_t? = nil) -> [String: Any] {
        var result: [String: Any] = ["state": state]
        if let pid = appPID, pid > 0 {
            var blocker: [String: Any] = ["pid": pid]
            if let application = NSRunningApplication(processIdentifier: pid) {
                if let name = application.localizedName { blocker["name"] = name }
                if let bundleID = application.bundleIdentifier { blocker["bundleID"] = bundleID }
            }
            result["blockingApplication"] = blocker
        }
        return result
    }

    func visibleScriptRow(_ locate: () -> AXUIElement?) throws -> AXUIElement {
        guard let item = locate(), let intendedWindow = window(of: item) else {
            throw BridgeError("Cannot identify the script row's window. Script was not run.")
        }
        var pid: pid_t = 0
        guard AXUIElementGetPid(app, &pid) == .success else {
            throw BridgeError("Cannot resolve CorelDRAW PID. Script was not run.")
        }
        debug("Raise script window", element: intendedWindow)
        guard AXUIElementPerformAction(intendedWindow, kAXRaiseAction as CFString) == .success else {
            throw BridgeError("Cannot raise the Scripts window. Script was not run.")
        }
        var previousDiagnostic = ""
        var coveringApplication: String?
        do {
            return try wait("Scripts window to be visible at the script click point") {
                coveringApplication = nil
                guard let current = locate(), let currentWindow = self.window(of: current),
                      CFEqual(currentWindow, intendedWindow), let point = try? self.scriptClickPoint(current) else { return nil }
                let hit = self.globalHit(at: point)
                var hitPID: pid_t = 0
                if let hit { AXUIElementGetPid(hit, &hitPID) }
                if hitPID > 0 && hitPID != pid {
                    coveringApplication = NSRunningApplication(processIdentifier: hitPID)?.localizedName ?? "Process \(hitPID)"
                }
                let hitWindow = hit.flatMap { self.window(of: $0) }
                let sameWindow = hitWindow.map { CFEqual($0, intendedWindow) } ?? false
                let focused = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
                let ready = hitPID == pid && sameWindow && focused
                let diagnostic = "Script click hit x=\(point.x) y=\(point.y) ownerPID=\(hitPID) role=\(hit.map { self.string($0, kAXRoleAttribute) } ?? "none") label=\(hit.map { self.label($0) } ?? "none") intendedWindow=\(self.label(intendedWindow)) actualWindow=\(hitWindow.map { self.label($0) } ?? "none") focused=\(focused) ready=\(ready)"
                if diagnostic != previousDiagnostic { self.debug(diagnostic); previousDiagnostic = diagnostic }
                return ready ? current : nil
            }
        } catch {
            if let coveringApplication {
                throw BridgeError("\(coveringApplication) covers the CorelDRAW Scripts inspector. Script was not run.")
            }
            throw error
        }
    }

    func doubleClick(_ element: AXUIElement) throws {
        let point = try scriptClickPoint(element)
        var pid: pid_t = 0
        guard AXUIElementGetPid(app, &pid) == .success else { throw BridgeError("Cannot resolve CorelDRAW PID") }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            throw BridgeError("CorelDRAW lost focus before script activation")
        }
        debug("Double-click script", element: element)
        for click in 1...2 {
            guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
                  let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else {
                throw BridgeError("Cannot create script activation event")
            }
            down.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
            if click == 1 { RunLoop.current.run(until: Date().addingTimeInterval(0.06)) }
        }
    }

    func scriptRow(named name: String, in section: AXUIElement? = nil) -> AXUIElement? {
        let matches: (AXUIElement) -> Bool = {
            self.string($0, kAXRoleAttribute) == kAXRowRole && self.label($0) == name
        }
        guard let section else { return find(matches) }
        guard (attribute(section, kAXDisclosingAttribute) as? Bool) == true else { return nil }
        // Outline rows need not be AXChildren of the row that discloses them.
        if let disclosed = attribute(section, kAXDisclosedRowsAttribute) as? [AXUIElement],
           let row = disclosed.lazy.compactMap({ self.first(in: $0, where: matches) }).first { return row }
        if let row = first(in: section, skippingRoot: true, where: matches) { return row }
        // Some custom outlines expose hierarchy only through ordered rows and levels.
        var ancestor = attribute(section, kAXParentAttribute).map { $0 as! AXUIElement }
        for _ in 0..<10 {
            guard let current = ancestor else { break }
            if let rows = attribute(current, kAXRowsAttribute) as? [AXUIElement],
               let index = rows.firstIndex(where: { CFEqual($0, section) }),
               let level = attribute(section, kAXDisclosureLevelAttribute) as? NSNumber {
                for row in rows.dropFirst(index + 1) {
                    guard let rowLevel = attribute(row, kAXDisclosureLevelAttribute) as? NSNumber,
                          rowLevel.intValue > level.intValue else { break }
                    if matches(row) { return row }
                }
                return nil
            }
            ancestor = attribute(current, kAXParentAttribute).map { $0 as! AXUIElement }
        }
        return nil
    }

    @discardableResult
    func expandRow(named name: String, in section: AXUIElement? = nil, refresh: Bool = false) throws -> AXUIElement {
        let row = try wait("\(name) script section") {
            self.scriptRow(named: name, in: section)
        }
        debug("Expanding \(name)", element: row)
        if ProcessInfo.processInfo.environment["CORELDRAW_DEBUG"] == "1" {
            var names: CFArray?
            AXUIElementCopyAttributeNames(row, &names)
            FileHandle.standardError.write(Data("Row attributes: \(names as? [String] ?? [])\n".utf8))
            children(row).forEach { debug("Row child", element: $0) }
        }
        if refresh, (attribute(row, kAXDisclosingAttribute) as? Bool) == true {
            try set(row, kAXDisclosingAttribute, kCFBooleanFalse)
            _ = try wait("\(name) script section to collapse") {
                guard let current = self.scriptRow(named: name, in: section),
                      (self.attribute(current, kAXDisclosingAttribute) as? Bool) == false else { return nil }
                return current
            }
        }
        let current = try wait("\(name) script section") {
            self.scriptRow(named: name, in: section)
        }
        if (attribute(current, kAXDisclosingAttribute) as? Bool) != true {
            try set(current, kAXDisclosingAttribute, kCFBooleanTrue)
        }
        return try wait("\(name) script section to expand") {
            guard let expanded = self.scriptRow(named: name, in: section),
                  (self.attribute(expanded, kAXDisclosingAttribute) as? Bool) == true else { return nil }
            return expanded
        }
    }

    func isModalWindow(_ element: AXUIElement) -> Bool {
        let fetched = values(element, [kAXRoleAttribute, kAXSubroleAttribute, kAXModalAttribute])
        let role = fetched[0] as? String ?? "", subrole = fetched[1] as? String ?? ""
        return [kAXSheetRole, "AXDialog"].contains(role) || ["AXDialog", "AXSystemDialog"].contains(subrole) || (fetched[2] as? Bool) == true
    }

    // Dialogs are top-level windows, and sheets hang directly off their window, so a
    // whole-tree search is unnecessary. That search grew with the drawing and cost seconds.
    func modal() -> AXUIElement? {
        for window in attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
            if isModalWindow(window) { return window }
            if let sheet = children(window).first(where: { string($0, kAXRoleAttribute) == kAXSheetRole }) { return sheet }
        }
        return nil
    }

    func button(_ name: String, in root: AXUIElement? = nil) -> AXUIElement? {
        first(in: root) {
            string($0, kAXRoleAttribute) == kAXButtonRole &&
            [string($0, kAXTitleAttribute), string($0, kAXDescriptionAttribute), string($0, kAXHelpAttribute)]
                .contains(where: { $0 == name || $0 == name + "..." || $0 == name + "…" })
        }
    }

    func center(_ element: AXUIElement) throws -> CGPoint {
        guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute) else {
            throw BridgeError("Control has no accessible bounds: \(label(element))")
        }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &dimensions), dimensions.width > 0, dimensions.height > 0 else {
            throw BridgeError("Control has invalid bounds: \(label(element))")
        }
        return CGPoint(x: point.x + dimensions.width / 2, y: point.y + dimensions.height / 2)
    }

    func menuMouse(_ element: AXUIElement, click: Bool) throws {
        let point = try center(element)
        var pid: pid_t = 0
        AXUIElementGetPid(app, &pid)
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { throw BridgeError("CorelDRAW lost focus before menu selection") }
        var hitPID: pid_t = 0
        if let hit = globalHit(at: point) { AXUIElementGetPid(hit, &hitPID) }
        debug("Menu click hit x=\(point.x) y=\(point.y) ownerPID=\(hitPID) expectedPID=\(pid)")
        guard hitPID == pid else { throw BridgeError("CorelDRAW menu is covered or not visible at its click point. Script was not run.") }
        let types: [CGEventType] = click ? [.leftMouseDown, .leftMouseUp] : [.mouseMoved]
        for type in types {
            guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { throw BridgeError("Cannot create menu pointer event") }
            event.post(tap: .cghidEventTap)
        }
    }

    func showScripts() throws {
        if find({ string($0, kAXRoleAttribute) == kAXRowRole && label($0) == "JavaScript" }) != nil { return }
        let menuBar = try wait("CorelDRAW menu bar") {
            self.attribute(self.app, kAXMenuBarAttribute).map { $0 as! AXUIElement }
        }
        guard let window = children(menuBar).first(where: { string($0, kAXTitleAttribute) == "Window" }) else {
            throw BridgeError("English Window menu was not found")
        }
        try press(window)
        debug("Window opened", element: window)
        let inspectors = try wait("Inspectors submenu") {
            self.children(window).flatMap { self.children($0) }.first { self.string($0, kAXTitleAttribute) == "Inspectors" }
        }
        debug("Inspectors found", element: inspectors)
        try menuMouse(inspectors, click: false)
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        // Corel's custom menu returns success for AXPress while leaving the wrong
        // inspector active. Click the live menu item using its current AX bounds.
        let command = try wait("Scripts menu item") {
            self.children(inspectors).flatMap { self.children($0) }.first { self.string($0, kAXTitleAttribute) == "Scripts" }
        }
        debug("Scripts found", element: command)
        try menuMouse(command, click: true)
    }

    func run(path: String, prefix: String, beforeActivation: () throws -> Void = {}) throws -> [String: Any] {
        guard modal() == nil else { throw BridgeError("CorelDRAW has an unrelated modal dialog. Close it before running a script.") }
        mark("modalCheck")
        try showScripts()
        mark("showScripts")
        // CorelDRAW 2021 exposes script rows but not its custom Load/Run toolbar buttons.
        // Refreshing User Scripts discovers the managed script and re-reads its contents.
        let javascript = try expandRow(named: "JavaScript")
        mark("expandJavaScript")
        let userScripts = try expandRow(named: "User Scripts", in: javascript, refresh: true)
        mark("refreshUserScripts")
        _ = try wait("\(ManagedScript.name) script row") {
            self.scriptRow(named: ManagedScript.name, in: userScripts)
        }
        mark("findScriptRow")
        let item = try visibleScriptRow { self.scriptRow(named: ManagedScript.name, in: userScripts) }
        mark("scriptRowVisible")
        guard Date() < deadline else { throw BridgeError("Deadline expired before script activation. Script was not run.") }
        _ = try center(item)
        var pid: pid_t = 0
        guard AXUIElementGetPid(app, &pid) == .success,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            throw BridgeError("CorelDRAW lost focus before script activation. Script was not run.")
        }
        try beforeActivation()
        runWasPressed = true
        let windowsBefore = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        mark("activate")
        try doubleClick(item) // Exactly one double-click; never retry activation.
        var response: [String: Any]?
        var parseFailure: Error?
        func carriesResponse(_ element: AXUIElement) -> Bool {
            for text in values(element, [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute]) {
                guard let text = text as? String, text.hasPrefix(prefix) else { continue }
                do {
                    if let parsed = try ScriptResponse.parse(text, prefix: prefix) {
                        responseReceived = true
                        response = parsed
                        return true
                    }
                } catch { parseFailure = error; return true }
            }
            return false
        }
        // The script reports through an alert window. Search new and modal windows on
        // every poll, and the whole application only about once a second as a fallback.
        var polls = 0
        let responseElement = try wait("matching script response") {
            polls += 1
            let windows = self.attribute(self.app, kAXWindowsAttribute) as? [AXUIElement] ?? []
            let candidates = windows.filter { window in
                !windowsBefore.contains { CFEqual($0, window) } || self.isModalWindow(window)
            }
            for window in candidates {
                if let hit = self.first(in: window, where: carriesResponse) { return hit }
            }
            if polls % 8 == 0 { return self.first(where: carriesResponse) }
            return nil
        }
        mark("response")
        // Only dismiss the dialog that contains the exact response marker, never another alert.
        let carriesMarker: (AXUIElement) -> Bool = { element in
            [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute].contains { self.string(element, $0).hasPrefix(prefix) }
        }
        let dialog = window(of: responseElement) ?? modal()
        if let dialog, first(in: dialog, where: carriesMarker) != nil {
            if let ok = button("OK", in: dialog) {
                do { try press(ok) }
                catch { dismissalError = error.localizedDescription }
            } else {
                dismissalError = "Cannot find the OK button on the script response"
            }
        }
        mark("dismiss")
        if let error = parseFailure { throw error }
        guard let result = response else { throw BridgeError("No matching script response") }
        return result
    }
}
