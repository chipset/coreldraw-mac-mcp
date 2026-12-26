// Renders barcode rectangles from JSON and decodes them with the Vision framework.
// Usage: swift scripts/verify-barcodes.swift symbols.json  → one decoded payload per line.
import Foundation
import CoreGraphics
import Vision

struct Rect: Decodable { let x, y, width, height: Double }
struct Symbol: Decodable { let type: String; let rects: [Rect]; let widthModules, heightModules: Double }

let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let symbols = try JSONDecoder().decode([Symbol].self, from: data)
let scale = 6.0, margin = 20.0
for symbol in symbols {
    let width = Int(symbol.widthModules * scale + margin * 2), height = Int(symbol.heightModules * scale + margin * 2)
    let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setFillColor(gray: 0, alpha: 1)
    for rect in symbol.rects {
        // CGContext's origin is lower-left, matching the module geometry.
        context.fill(CGRect(x: margin + rect.x * scale, y: margin + rect.y * scale, width: rect.width * scale, height: rect.height * scale))
    }
    let request = VNDetectBarcodesRequest()
    request.symbologies = symbol.type == "qr" ? [.qr] : symbol.type == "ean13" ? [.ean13] : [.code128]
    try VNImageRequestHandler(cgImage: context.makeImage()!, options: [:]).perform([request])
    let payload = (request.results ?? []).first?.payloadStringValue ?? "<none>"
    print(payload.replacingOccurrences(of: "\n", with: "\\n"))
}
