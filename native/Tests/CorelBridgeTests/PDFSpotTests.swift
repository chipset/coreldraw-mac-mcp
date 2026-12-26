import Foundation
import XCTest
import zlib
@testable import CorelBridge

final class PDFSpotTests: XCTestCase {
    // Write real page trees and xref tables so Core Graphics resolves the actual
    // page resources, ignoring unrelated PDF object text.
    private func check(_ pages: [[String]], spot: String = "Cut Contour", compressed: Bool = false) throws -> [[String: Any]] {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".pdf")
        defer { try? FileManager.default.removeItem(at: file) }
        var objects: [Data] = []
        func add(_ source: String) { objects.append(Data(source.utf8)) }
        add("<< /Type /Catalog /Pages 2 0 R >>")
        let kids = pages.indices.map { "\($0 + 4) 0 R" }.joined(separator: " ")
        add("<< /Type /Pages /Count \(pages.count) /Kids [\(kids)] >>")
        add("[/Separation /Cut#20Contour /DeviceGray << /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>]")
        var streams: [Data] = []
        for page in pages {
            var refs: [String] = []
            for content in page {
                refs.append("\(4 + pages.count + streams.count) 0 R")
                var bytes = Data(content.utf8)
                if compressed {
                    let source = Array(bytes)
                    var size = compressBound(uLong(source.count))
                    var packed = [UInt8](repeating: 0, count: Int(size))
                    XCTAssertEqual(compress(&packed, &size, source, uLong(source.count)), Z_OK)
                    bytes = Data(packed.prefix(Int(size)))
                }
                let filter = compressed ? "/Filter [/FlateDecode]" : ""
                streams.append(Data("<< \(filter) /Length \(bytes.count) >>\nstream\n".utf8) + bytes + Data("\nendstream".utf8))
            }
            add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /ColorSpace << /Ink 3 0 R >> >> /Contents [\(refs.joined(separator: " "))] >>")
        }
        objects += streams
        var pdf = Data("%PDF-1.5\n% /Separation /Comment\n".utf8)
        var xref = "xref\n0 \(objects.count + 1)\n0000000000 65535 f \n"
        for (i, object) in objects.enumerated() {
            xref += String(format: "%010d 00000 n \n", pdf.count)
            pdf += Data("\(i + 1) 0 obj\n".utf8) + object + Data("\nendobj\n".utf8)
        }
        pdf += Data("\(xref)trailer\n<< /Size \(objects.count + 1) /Root 1 0 R >>\nstartxref\n\(pdf.count)\n%%EOF\n".utf8)
        try pdf.write(to: file)
        let report = try PDFSpot.verify(path: file.path, name: spot)
        return try XCTUnwrap(report["pages"] as? [[String: Any]])
    }

    func testMatchesOnlyAPaintedNamedStrokeOnEachPage() throws {
        let reports = try check([
            ["q 0 0 0 RG Q\n", "/Ink CS 0.8 SCN 10 10 5 5 re s"],
            ["/Ink cs 1 scn 10 10 5 5 re f"],
            ["% /Ink CS 1 SCN 10 10 5 5 re S\n0 G 0 0 1 1 re S"],
            ["/Ink CS 1 SCN 1 1 2 2 re 0 G S"],
            ["/Ink CS 0 SCN 10 10 5 5 re B"],
            ["/Ink CS 1 SCN q 0 G Q 10 10 m 30 30 l S"],
            ["/Ink CS 1 SCN S"],
        ])
        XCTAssertEqual(reports.map { $0["stroke"] as? Bool }, [true, false, false, false, false, true, false])
        XCTAssertEqual(reports[0]["alias"] as? String, "Ink")
        XCTAssertEqual(try XCTUnwrap(reports[0]["tint"] as? Double), 0.8, accuracy: 0.0001)
    }

    func testRequiresThePageResourceToMatchTheSpotName() throws {
        let reports = try check([["/Ink CS 1 SCN 1 1 5 5 re S"]], spot: "Comment")
        XCTAssertEqual(reports[0]["stroke"] as? Bool, false)
    }

    func testPaintedStrokeCanAppearInLaterCompressedStreams() throws {
        let reports = try check([["0 G 0 0 10 10 re S\n", "/Ink CS 1 SCN 20 20 5 5 re S"]], compressed: true)
        XCTAssertEqual(reports[0]["stroke"] as? Bool, true)
        XCTAssertEqual(reports[0]["tint"] as? Double, 1)
    }
}
