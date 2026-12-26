import XCTest
@testable import SenderModel

final class CommandRunnerTests: XCTestCase {
    func testOnlySendUsesTheTransportStallTimerInsteadOfTheProcessDeadline() async throws {
        let script = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: script) }
        try "/bin/sleep 0.3\nprintf '%s' \"$1\"\n".write(to: script, atomically: true, encoding: .utf8)
        let result = try await CommandRunner.runCLI(executable: "/bin/sh", script: script.path,
                                                    arguments: ["send"], timeout: 0.05)
        XCTAssertEqual(String(decoding: result, as: UTF8.self), "send")
        do {
            _ = try await CommandRunner.runCLI(executable: "/bin/sh", script: script.path,
                                               arguments: ["inspect", "--job", "send"], timeout: 0.05)
            XCTFail("Non-send jobs still need a deadline")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("timed out"))
        }
    }

    func testReturnsOutputWithoutShellInterpolation() async throws {
        let output = try await CommandRunner.run(executable: "/usr/bin/printf", arguments: ["%s", "{\"value\":\"$(touch never)\"}"])
        XCTAssertEqual(String(data: output, encoding: .utf8), "{\"value\":\"$(touch never)\"}")
    }
    func testNonzeroExitIncludesCLIError() async {
        do {
            _ = try await CommandRunner.run(executable: "/usr/bin/false", arguments: [])
            XCTFail("A failed command must throw")
        } catch { XCTAssertTrue(error.localizedDescription.contains("1")) }
    }
    func testStopsTimedOutProcessWithoutRetry() async {
        do {
            _ = try await CommandRunner.run(executable: "/bin/sleep", arguments: ["5"], timeout: 0.05)
            XCTFail("A timed-out command must throw")
        } catch { XCTAssertTrue(error.localizedDescription.contains("timed out")) }
    }
}
