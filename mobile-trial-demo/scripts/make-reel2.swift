import AVFoundation
import AppKit
import CoreGraphics
import VideoToolbox

// make-reel2 — frame-accurate composer: trim/concatenate clips, burn in Chinese
// subtitles, highlight boxes, title + end cards.  usage: make-reel2 spec.json

struct Spec: Decodable {
    struct Segment: Decodable { let file: String; let start: Double; let end: Double }
    struct Card: Decodable { let start: Double; let end: Double; let title: String; let subtitle: String? }
    struct Cue: Decodable { let start: Double; let end: Double; let text: String; let rect: [Double]? }
    let segments: [Segment]
    let cards: [Card]?
    let cues: [Cue]?
    let output: String
    let banner: String?
}

let args = CommandLine.arguments
guard args.count >= 2, let data = FileManager.default.contents(atPath: args[1]),
      let spec = try? JSONDecoder().decode(Spec.self, from: data) else {
    print("usage: make-reel2 spec.json"); exit(1)
}

let FPS: Int32 = 30

// MARK: source access (image generator — frame accurate, decode-order safe)
final class SourceStream {
    private let gen: AVAssetImageGenerator
    private var cache: [Double: CGImage] = [:]
    init?(file: String) {
        let asset = AVURLAsset(url: URL(fileURLWithPath: file))
        guard asset.tracks(withMediaType: .video).first != nil else { return nil }
        let g = AVAssetImageGenerator(asset: asset)
        g.appliesPreferredTrackTransform = true
        g.requestedTimeToleranceBefore = CMTime(seconds: 0.02, preferredTimescale: 600)
        g.requestedTimeToleranceAfter = CMTime(seconds: 0.02, preferredTimescale: 600)
        self.gen = g
    }
    func image(at t: Double) -> CGImage? {
        let key = (t * 100).rounded() / 100
        if let c = cache[key] { return c }
        let time = CMTime(seconds: t, preferredTimescale: 600)
        guard let img = try? gen.copyCGImage(at: time, actualTime: nil) else { return nil }
        if cache.count > 8 { cache.removeAll() }
        cache[key] = img
        return img
    }
}

struct Seg { let start: Double; let end: Double; let stream: SourceStream; let offset: Double }

var segments: [Seg] = []
var cursor = 0.0
var size = CGSize(width: 1080, height: 2400)
for (i, sg) in spec.segments.enumerated() {
    guard let st = SourceStream(file: sg.file) else { print("cannot open \(sg.file)"); exit(1) }
    if i == 0, let first = st.image(at: sg.start) { size = CGSize(width: first.width, height: first.height) }
    segments.append(Seg(start: sg.start, end: sg.end, stream: st, offset: cursor))
    cursor += (sg.end - sg.start)
}
let total = cursor
let W = size.width, H = size.height
let totalFrames = Int(round(total * Double(FPS)))
print("total=\(String(format: "%.2f", total))s frames=\(totalFrames) size=\(Int(W))x\(Int(H))")

// MARK: drawing helpers
func fnt(_ px: CGFloat, bold: Bool = true) -> NSFont {
    NSFont(name: bold ? "PingFangSC-Semibold" : "PingFangSC-Regular", size: px)
        ?? NSFont.systemFont(ofSize: px, weight: bold ? .semibold : .regular)
}
let paraCenter: NSParagraphStyle = {
    let p = NSMutableParagraphStyle(); p.alignment = .center; p.lineBreakMode = .byWordWrapping; return p
}()

func drawText(_ text: String, font: NSFont, color: NSColor, rect: CGRect, paragraph: NSParagraphStyle = paraCenter) {
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color, .paragraphStyle: paragraph]
    (text as NSString).draw(in: rect, withAttributes: attrs)
}

func drawCard(_ title: String, _ subtitle: String?, ctx: CGContext) {
    ctx.setFillColor(NSColor(calibratedRed: 0.043, green: 0.071, blue: 0.125, alpha: 1).cgColor)
    ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
    // soft accent band
    let colors = [NSColor(calibratedRed: 0.10, green: 0.28, blue: 0.55, alpha: 1).cgColor,
                  NSColor(calibratedRed: 0.043, green: 0.071, blue: 0.125, alpha: 1).cgColor] as CFArray
    if let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
        ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: H * 0.62), end: CGPoint(x: 0, y: H), options: [])
    }
    drawText(title, font: fnt(W * 0.072), color: .white,
             rect: CGRect(x: W * 0.08, y: H * 0.44, width: W * 0.84, height: H * 0.16))
    if let s = subtitle {
        drawText(s, font: fnt(W * 0.038, bold: false), color: NSColor(white: 0.82, alpha: 1),
                 rect: CGRect(x: W * 0.08, y: H * 0.36, width: W * 0.84, height: H * 0.08))
    }
    ctx.setFillColor(NSColor(calibratedRed: 0.0, green: 0.61, blue: 0.87, alpha: 1).cgColor)
    ctx.fill(CGRect(x: W * 0.39, y: H * 0.415, width: W * 0.22, height: 6))
}

func drawSubtitle(_ text: String, ctx: CGContext) {
    let f = fnt(W * 0.042)
    let attrs: [NSAttributedString.Key: Any] = [.font: f, .foregroundColor: NSColor.white, .paragraphStyle: paraCenter]
    let maxW = W * 0.86
    let bounds = (text as NSString).boundingRect(with: NSSize(width: maxW, height: 2000),
                                                 options: [.usesLineFragmentOrigin], attributes: attrs)
    let padX = W * 0.034, padY = H * 0.011
    let bw = min(maxW + padX * 2, W * 0.94), bh = bounds.height + padY * 2
    let r = CGRect(x: (W - bw) / 2, y: H * 0.045, width: bw, height: bh)
    let path = CGPath(roundedRect: r, cornerWidth: bh * 0.3, cornerHeight: bh * 0.3, transform: nil)
    ctx.setFillColor(NSColor(calibratedRed: 0.02, green: 0.03, blue: 0.06, alpha: 0.82).cgColor)
    ctx.addPath(path); ctx.fillPath()
    drawText(text, font: f, color: .white, rect: r.insetBy(dx: padX, dy: padY))
}

func drawHighlight(_ rect: [Double], ctx: CGContext) {
    guard rect.count == 4 else { return }
    let x = rect[0] * W, yTop = rect[1] * H, w = rect[2] * W, h = rect[3] * H
    let r = CGRect(x: x, y: H - yTop - h, width: w, height: h)
    let path = CGPath(roundedRect: r, cornerWidth: 18, cornerHeight: 18, transform: nil)
    ctx.setFillColor(NSColor(calibratedRed: 1.0, green: 0.78, blue: 0.15, alpha: 0.13).cgColor)
    ctx.addPath(path); ctx.fillPath()
    ctx.setStrokeColor(NSColor(calibratedRed: 1.0, green: 0.78, blue: 0.15, alpha: 0.95).cgColor)
    ctx.setLineWidth(5)
    ctx.addPath(path); ctx.strokePath()
}

func drawBanner(_ text: String, ctx: CGContext) {
    let f = fnt(W * 0.028, bold: false)
    let attrs: [NSAttributedString.Key: Any] = [.font: f, .foregroundColor: NSColor(white: 1, alpha: 0.6)]
    (text as NSString).draw(at: CGPoint(x: W * 0.04, y: H - W * 0.028 - H * 0.02), withAttributes: attrs)
}

// MARK: writer
let outURL = URL(fileURLWithPath: spec.output)
try? FileManager.default.removeItem(at: outURL)
try? FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
let writer = try AVAssetWriter(outputURL: outURL, fileType: .mp4)
let settings: [String: Any] = [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: Int(W),
    AVVideoHeightKey: Int(H),
    AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: 8_000_000,
        AVVideoMaxKeyFrameIntervalKey: 60,
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel
    ]
]
let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input,
    sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                                  kCVPixelBufferWidthKey as String: Int(W),
                                  kCVPixelBufferHeightKey as String: Int(H)])
writer.add(input)
writer.startWriting()
writer.startSession(atSourceTime: .zero)

guard let ctxPool = adaptor.pixelBufferPool else { print("no pool"); exit(1) }

let cs = CGColorSpaceCreateDeviceRGB()
for i in 0..<totalFrames {
    while !input.isReadyForMoreMediaData { usleep(2000) }
    let t = Double(i) / Double(FPS)
    // pick segment
    guard let seg = segments.first(where: { t >= $0.offset && t < $0.offset + ($0.end - $0.start) }) ?? segments.last else { break }
    let srcTime = seg.start + max(0, t - seg.offset)
    guard let cg = seg.stream.image(at: srcTime) else { continue }

    var pb: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, ctxPool, &pb)
    guard let buffer = pb else { continue }
    CVPixelBufferLockBaseAddress(buffer, [])
    guard let base = CVPixelBufferGetBaseAddress(buffer),
          let c = CGContext(data: base, width: Int(W), height: Int(H), bitsPerComponent: 8,
                            bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: cs,
                            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else {
        CVPixelBufferUnlockBaseAddress(buffer, []); continue
    }
    c.draw(cg, in: CGRect(x: 0, y: 0, width: W, height: H))

    let nsctx = NSGraphicsContext(cgContext: c, flipped: false)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = nsctx

    for cue in (spec.cues ?? []) where t >= cue.start && t < cue.end {
        if let r = cue.rect { drawHighlight(r, ctx: c) }
        drawSubtitle(cue.text, ctx: c)
    }
    for card in (spec.cards ?? []) where t >= card.start && t < card.end {
        drawCard(card.title, card.subtitle, ctx: c)
    }
    if let b = spec.banner { drawBanner(b, ctx: c) }

    NSGraphicsContext.restoreGraphicsState()
    CVPixelBufferUnlockBaseAddress(buffer, [])
    adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: FPS))
}
input.markAsFinished()
let sem = DispatchSemaphore(value: 0)
writer.finishWriting { sem.signal() }
sem.wait()
if writer.status == .completed {
    let sz = (try? FileManager.default.attributesOfItem(atPath: spec.output)[.size] as? Int) ?? 0
    print("exported \(spec.output) (\(sz ?? 0) bytes)")
} else {
    print("failed: \(writer.error?.localizedDescription ?? "?")")
    exit(1)
}
