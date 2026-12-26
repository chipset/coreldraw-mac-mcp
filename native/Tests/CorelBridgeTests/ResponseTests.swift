import XCTest
@testable import CorelBridge

final class ResponseTests: XCTestCase {
    func testResetFailureRetainsConfirmedResultAndPendingRecovery() {
        var pending = true
        let result = ScriptResponse.finalize(["ok": true, "result": 42], confirmed: true,
            dismissalError: nil, resetScript: { throw BridgeError("Idle script write failed") },
            clearRecovery: { pending = false }, recoveryRequired: pending)
        XCTAssertEqual(result["ok"] as? Bool, true)
        XCTAssertEqual(result["result"] as? Int, 42)
        XCTAssertEqual(result["executionConfirmed"] as? Bool, true)
        XCTAssertEqual(result["recoveryRequired"] as? Bool, true)
        XCTAssertTrue((result["cleanupError"] as? String)?.contains("Idle script write failed") == true)
        XCTAssertTrue(pending)
    }

    func testDismissalFailurePreservesResponseAndClearsRecoveryOnlyAfterReset() {
        var pending = true, reset = false
        let result = ScriptResponse.finalize(["ok": true, "result": false], confirmed: true,
            dismissalError: "Dismissal failed", resetScript: { reset = true },
            clearRecovery: { XCTAssertTrue(reset); pending = false }, recoveryRequired: pending)
        XCTAssertEqual(result["result"] as? Bool, false)
        XCTAssertEqual(result["ok"] as? Bool, true)
        XCTAssertEqual(result["recoveryRequired"] as? Bool, false)
        XCTAssertTrue((result["cleanupError"] as? String)?.contains("Dismissal failed") == true)
    }

    func testFailedRecoveryCleanupPreservesPrimaryScriptErrorAndDismissalWarning() {
        let result = ScriptResponse.finalize(["ok": false, "error": "Layer locked"], confirmed: true,
            dismissalError: "Dismissal failed", resetScript: {},
            clearRecovery: { throw BridgeError("Record still present") }, recoveryRequired: true)
        XCTAssertEqual(result["error"] as? String, "Layer locked")
        XCTAssertEqual(result["ok"] as? Bool, false)
        XCTAssertEqual(result["recoveryRequired"] as? Bool, true)
        let warning = result["cleanupError"] as? String
        XCTAssertTrue(warning?.contains("Dismissal failed") == true)
        XCTAssertTrue(warning?.contains("Record still present") == true)
    }

    func testUnconfirmedOutcomeLeavesRecoveryPendingAfterReset() {
        var reset = false
        let result = ScriptResponse.finalize(["ok": false, "error": "No matching response"], confirmed: false,
            dismissalError: nil, resetScript: { reset = true },
            clearRecovery: { XCTFail("Unconfirmed script must retain recovery") }, recoveryRequired: true)
        XCTAssertTrue(reset)
        XCTAssertEqual(result["error"] as? String, "No matching response")
        XCTAssertNil(result["cleanupError"])
    }

    func testOnlyExactRequestPrefixIsAccepted() throws {
        XCTAssertNil(try ScriptResponse.parse("Other alert", prefix: "MCP_123:"))
        XCTAssertNil(try ScriptResponse.parse("MCP_OLD:{\"ok\":true}", prefix: "MCP_123:"))
        XCTAssertNil(try ScriptResponse.parse("leading MCP_123:{\"ok\":true}", prefix: "MCP_123:"))
        let result = try XCTUnwrap(ScriptResponse.parse("MCP_123:{\"ok\":true,\"result\":{\"name\":\"café\"}}", prefix: "MCP_123:"))
        XCTAssertEqual((result["result"] as? [String: String])?["name"], "café")
    }
    func testScriptFailureRemainsFailure() throws {
        let result = try XCTUnwrap(ScriptResponse.parse("MCP_123:{\"ok\":false,\"error\":\"No active document\"}", prefix: "MCP_123:"))
        XCTAssertEqual(result["ok"] as? Bool, false)
        XCTAssertEqual(result["error"] as? String, "No active document")
    }
    func testMalformedOrOversizedPayloadDoesNotBecomeSuccess() {
        XCTAssertThrowsError(try ScriptResponse.parse("MCP_123:bad", prefix: "MCP_123:"))
        XCTAssertThrowsError(try ScriptResponse.parse("MCP_123:{\"result\":1}", prefix: "MCP_123:"))
        XCTAssertThrowsError(try ScriptResponse.parse("MCP_123:{\"ok\":true}", prefix: "MCP_123:", limit: 4))
    }
}
