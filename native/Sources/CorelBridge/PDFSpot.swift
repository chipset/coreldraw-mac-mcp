import CoreGraphics
import Foundation

// Core Graphics resolves the page tree, resource dictionaries and compressed
// streams. Verify path painting, not just a swatch in the document's resources.
enum PDFSpot {
    static func verify(path: String, name: String) throws -> [String: Any] {
        let url = URL(fileURLWithPath: path)
        let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true,
              let size = info.fileSize, size > 0, size <= 512 * 1024 * 1024,
              let document = CGPDFDocument(url as CFURL), document.isUnlocked,
              (1...1000).contains(document.numberOfPages) else {
            throw BridgeError("Expected a readable regular PDF of at most 512 MiB and 1000 pages")
        }
        var pages: [[String: Any]] = []
        var remainingStreams = 20_000
        for index in 1...document.numberOfPages {
            guard let page = document.page(at: index) else {
                throw BridgeError("Could not read PDF page \(index)")
            }
            try validateContentStreams(page, remaining: &remainingStreams)
            let report = try SpotScan(name: name).scan(page, index: index)
            pages.append(report)
        }
        return ["ok": true, "name": name, "pages": pages]
    }

    // Accept the unfiltered and Flate content streams produced by CorelDRAW.
    // A filter this check cannot handle must not look like a missing spot.
    private static func validateContentStreams(_ page: CGPDFPage, remaining: inout Int) throws {
        func validate(_ stream: CGPDFStreamRef) throws {
            remaining -= 1
            guard remaining >= 0, let dictionary = CGPDFStreamGetDictionary(stream) else {
                throw BridgeError("PDF content stream limit exceeded or invalid stream")
            }
            var filter: CGPDFObjectRef?
            guard CGPDFDictionaryGetObject(dictionary, "Filter", &filter) else { return }
            var name: UnsafePointer<CChar>?
            var filters: CGPDFArrayRef?
            if CGPDFDictionaryGetArray(dictionary, "Filter", &filters), let filters, CGPDFArrayGetCount(filters) == 1 {
                CGPDFArrayGetName(filters, 0, &name)
            } else {
                CGPDFDictionaryGetName(dictionary, "Filter", &name)
            }
            guard let name, String(cString: name) == "FlateDecode" else {
                throw BridgeError("Unsupported PDF page content filter")
            }
        }
        guard let pageDictionary = page.dictionary else { throw BridgeError("Missing PDF page dictionary") }
        var array: CGPDFArrayRef?
        var stream: CGPDFStreamRef?
        if CGPDFDictionaryGetArray(pageDictionary, "Contents", &array), let array {
            for index in 0..<CGPDFArrayGetCount(array) {
                guard CGPDFArrayGetStream(array, index, &stream), let stream else {
                    throw BridgeError("Invalid PDF page content stream")
                }
                try validate(stream)
            }
        } else if CGPDFDictionaryGetStream(pageDictionary, "Contents", &stream), let stream {
            try validate(stream)
        } else {
            throw BridgeError("PDF page has no inspectable content stream")
        }
    }
}

private final class SpotScan {
    struct Stroke {
        var alias: String?
        var tint: Double?
    }

    let name: String
    var stroke = Stroke()
    var stack: [Stroke] = []
    var hasSegment = false
    var match: Stroke?
    var unsupported = false

    init(name: String) { self.name = name }

    static func state(_ info: UnsafeMutableRawPointer?) -> SpotScan {
        // The page scanner is synchronous and receives the unretained instance below.
        Unmanaged<SpotScan>.fromOpaque(info!).takeUnretainedValue()
    }

    func select(_ scanner: CGPDFScannerRef) {
        stroke = Stroke()
        var alias: UnsafePointer<CChar>?
        guard CGPDFScannerPopName(scanner, &alias), let alias else { unsupported = true; return }
        var space: CGPDFArrayRef?
        var family: UnsafePointer<CChar>?
        var ink: UnsafePointer<CChar>?
        let content = CGPDFScannerGetContentStream(scanner)
        guard let resource = CGPDFContentStreamGetResource(content, "ColorSpace", alias),
              CGPDFObjectGetValue(resource, .array, &space), let space,
              CGPDFArrayGetCount(space) == 4,
              CGPDFArrayGetName(space, 0, &family), let family, String(cString: family) == "Separation",
              CGPDFArrayGetName(space, 1, &ink), let ink, String(cString: ink) == name else { return }
        stroke.alias = String(cString: alias)
    }

    func setTint(_ scanner: CGPDFScannerRef) {
        guard stroke.alias != nil else { return }
        var tint: CGPDFReal = 0
        guard CGPDFScannerPopNumber(scanner, &tint), (0...1).contains(tint) else {
            stroke = Stroke()
            unsupported = true
            return
        }
        stroke.tint = Double(tint)
    }

    func scan(_ page: CGPDFPage, index: Int) throws -> [String: Any] {
        guard let table = CGPDFOperatorTableCreate() else { throw BridgeError("PDF operator table unavailable") }
        defer { CGPDFOperatorTableRelease(table) }
        func register(_ names: [String], _ callback: CGPDFOperatorCallback) {
            for key in names { CGPDFOperatorTableSetCallback(table, key, callback) }
        }
        register(["CS"]) { scanner, info in SpotScan.state(info).select(scanner) }
        register(["SC", "SCN"]) { scanner, info in SpotScan.state(info).setTint(scanner) }
        register(["RG", "G", "K"]) { _, info in SpotScan.state(info).stroke = Stroke() }
        register(["q"]) { scanner, info in
            let scan = SpotScan.state(info)
            if scan.stack.count >= 256 { scan.unsupported = true; CGPDFScannerStop(scanner); return }
            scan.stack.append(scan.stroke)
        }
        register(["Q"]) { _, info in
            let scan = SpotScan.state(info)
            guard let restored = scan.stack.popLast() else { scan.unsupported = true; scan.stroke = Stroke(); return }
            scan.stroke = restored
        }
        register(["re", "l", "c", "v", "y"]) { _, info in SpotScan.state(info).hasSegment = true }
        register(["f", "F", "f*", "n"]) { _, info in SpotScan.state(info).hasSegment = false }
        register(["S", "s", "B", "B*", "b", "b*"]) { _, info in
            let scan = SpotScan.state(info)
            if scan.hasSegment, let tint = scan.stroke.tint, tint > 0 { scan.match = scan.stroke }
            scan.hasSegment = false
        }
        register(["Do"]) { scanner, info in
            // Image XObjects have no vector strokes. Form content requires its own
            // graphics state and resource scope; absence of a page stroke is inconclusive.
            var key: UnsafePointer<CChar>?, subtype: UnsafePointer<CChar>?
            var stream: CGPDFStreamRef?
            guard CGPDFScannerPopName(scanner, &key), let key,
                  let resource = CGPDFContentStreamGetResource(CGPDFScannerGetContentStream(scanner), "XObject", key),
                  CGPDFObjectGetValue(resource, .stream, &stream), let stream,
                  let dictionary = CGPDFStreamGetDictionary(stream),
                  CGPDFDictionaryGetName(dictionary, "Subtype", &subtype),
                  let subtype, String(cString: subtype) == "Image" else { SpotScan.state(info).unsupported = true; return }
        }
        let contents = CGPDFContentStreamCreateWithPage(page)
        defer { CGPDFContentStreamRelease(contents) }
        let scanner = CGPDFScannerCreate(contents, table, Unmanaged.passUnretained(self).toOpaque())
        defer { CGPDFScannerRelease(scanner) }
        guard CGPDFScannerScan(scanner) && stack.isEmpty else {
            throw BridgeError("Could not validate content streams on PDF page \(index)")
        }
        if let alias = match?.alias, let tint = match?.tint {
            return ["page": index, "stroke": true, "alias": alias, "tint": tint]
        }
        if unsupported {
            return ["page": index, "stroke": NSNull(), "reason": "Unsupported form or incomplete graphics state"]
        }
        return ["page": index, "stroke": false]
    }
}
