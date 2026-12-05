// Apple Vision text recognition for src/devices/skills/vision-ocr.ts, which
// compiles this file with swiftc on first use and keeps one process running.
//
// stdin, one JSON object per line: {"id": "...", "image": "<base64 PNG/JPEG>"}
// stdout, one JSON object per line: {"id", "ms", "words": [{"text", "confidence", "box": [x, y, w, h]}], "error"?}
// Words are split on whitespace (like Tesseract, so "@handle", "#tag" and "500€"
// stay whole). Boxes are in image pixels, origin top left. Confidence is the
// line's, 0 to 1 (Vision only gives 0.3, 0.5 or 1).
//
// `vision-ocr --warm <marker>` reads one drawn word, writes <marker> and exits.
// macOS spends 20-45 s on the first text request of each new binary at each
// path (a copy or a rename starts over, and killing it loses the progress):
// the warm-up pays that once, in the background.
import CoreGraphics
import CoreText
import Foundation
import ImageIO
import Vision

struct Job: Decodable { let id: String; let image: String }
struct Word: Encodable { let text: String; let confidence: Float; let box: [Int] }
struct Reply: Encodable { let id: String; let ms: Double; let words: [Word]; let error: String? }

func pixels(_ rect: CGRect, _ width: Double, _ height: Double) -> [Int] {
    // Vision's rectangles are normalised with the origin at the bottom left.
    [Int((rect.minX * width).rounded()), Int(((1 - rect.maxY) * height).rounded()),
     Int((rect.width * width).rounded()), Int((rect.height * height).rounded())]
}

func recognize(_ image: CGImage) throws -> [Word] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["fr-FR", "en-US"]
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    let width = Double(image.width), height = Double(image.height)
    var words: [Word] = []
    for observation in request.results ?? [] {
        guard let candidate = observation.topCandidates(1).first else { continue }
        let text = candidate.string
        let line = observation.boundingBox
        let count = Double(max(text.count, 1))
        var index = text.startIndex
        while index < text.endIndex {
            guard !text[index].isWhitespace else { index = text.index(after: index); continue }
            var end = index
            while end < text.endIndex && !text[end].isWhitespace { end = text.index(after: end) }
            let range = index..<end
            var box = (try? candidate.boundingBox(for: range))?.boundingBox
            if box == nil || box!.width <= 0 {
                // No box for this run: its share of the line, by characters.
                let start = Double(text.distance(from: text.startIndex, to: index)) / count
                let share = Double(text.distance(from: index, to: end)) / count
                box = CGRect(x: line.minX + line.width * start, y: line.minY, width: line.width * share, height: line.height)
            }
            words.append(Word(text: String(text[range]), confidence: candidate.confidence, box: pixels(box!, width, height)))
            index = end
        }
    }
    return words
}

func warm(marker: String) -> Never {
    let context = CGContext(data: nil, width: 400, height: 100, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 400, height: 100))
    let font = CTFontCreateWithName("Helvetica" as CFString, 48, nil)
    let text = NSAttributedString(string: "Bonjour", attributes: [.init(kCTFontAttributeName as String): font])
    context.textPosition = CGPoint(x: 20, y: 30)
    CTLineDraw(CTLineCreateWithAttributedString(text), context)
    let words = (try? recognize(context.makeImage()!)) ?? []
    FileManager.default.createFile(atPath: marker, contents: Data(words.map(\.text).joined(separator: " ").utf8))
    exit(0)
}

let arguments = CommandLine.arguments
if arguments.count == 3 && arguments[1] == "--warm" { warm(marker: arguments[2]) }

let encoder = JSONEncoder()
setvbuf(stdout, nil, _IOLBF, 0)
while let raw = readLine() {
    guard let job = try? JSONDecoder().decode(Job.self, from: Data(raw.utf8)) else { continue }
    let started = Date()
    var words: [Word] = []
    var error: String? = nil
    if let data = Data(base64Encoded: job.image),
       let source = CGImageSourceCreateWithData(data as CFData, nil),
       let image = CGImageSourceCreateImageAtIndex(source, 0, nil) {
        do { words = try recognize(image) } catch let failure { error = "\(failure)" }
    } else {
        error = "could not decode the image"
    }
    let reply = Reply(id: job.id, ms: Date().timeIntervalSince(started) * 1000, words: words, error: error)
    print(String(decoding: try! encoder.encode(reply), as: UTF8.self))
}
