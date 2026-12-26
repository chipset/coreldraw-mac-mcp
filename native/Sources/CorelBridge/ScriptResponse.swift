import Foundation

struct BridgeError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}

enum ScriptResponse {
    // A confirmed response is authoritative even when follow-up UI or file operations fail.
    // Keep the interlock until the managed script is inert and its response was observed.
    static func finalize(_ outcome: [String: Any], confirmed: Bool, dismissalError: String?,
                         resetScript: () throws -> Void, clearRecovery: () throws -> Void,
                         recoveryRequired: @autoclosure () -> Bool) -> [String: Any] {
        var warnings = [String]()
        if let dismissalError { warnings.append("Response dialog: \(dismissalError)") }
        do {
            try resetScript()
            if confirmed { try clearRecovery() }
        } catch {
            warnings.append("Managed script cleanup: \(error.localizedDescription)")
        }
        guard !warnings.isEmpty else { return outcome }
        var response = outcome
        response["cleanupError"] = warnings.joined(separator: " / ")
        response["executionConfirmed"] = confirmed
        response["recoveryRequired"] = recoveryRequired()
        return response
    }

    static func parse(_ text: String, prefix: String, limit: Int = 262_144) throws -> [String: Any]? {
        guard text.hasPrefix(prefix) else { return nil }
        let data = Data(text.dropFirst(prefix.count).utf8)
        guard data.count <= limit else { throw BridgeError("Script response exceeds the 256 KiB limit") }
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let ok = value["ok"] as? NSNumber, CFGetTypeID(ok) == CFBooleanGetTypeID() else {
            throw BridgeError("Script returned an invalid response envelope")
        }
        return value
    }
}
