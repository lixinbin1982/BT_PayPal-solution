import AVFoundation
import AppKit
import CoreImage

// make-reel — compose demo clips with Chinese subtitles / title cards, export H.264.
// usage: make-reel spec.json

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
guard args.count >= 2, let data = FileManager.default.contents(atPath: args[1]) else {
    print("usage: make-reel spec.json"); exit(1)
}
let spec = try JSONDecoder().decode(Spec.self, from: data)

// MARK: - composition
let comp = AVMutableComposition()
guard let vTrack = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else { exit(1) }
var cursor = CMTime.zero
var renderSize = CGSize(width: 1080, height: 2400)
for (i, seg) in spec.segments.enumerated() {
    let asset = AVURLAsset(url: URL(fileURLWithPath: seg.file))
    guard let src = asset.tracks(withMediaType: .video).first else { continue }
    if i == 0 { renderSize = src.naturalSize }
    let start = CMTime(seconds: seg.start, preferredTimescale: 600)
    let dur = CMTime(seconds: max(0.2, seg.end - seg.start), preferredTimescale: 600)
    try vTrack.insertTimeRange(CMTimeRange(start: start, duration: dur), of: src, at: cursor)
    cursor = CMTimeAdd(cursor, dur)
}
let total = CMTimeGetSeconds(cursor)
print("composed duration=\(String(format: "%.2f", total))s size=\(Int(renderSize.width))x\(Int(renderSize.height))")

// MARK: - text rendering helpers
let W = renderSize.width, H = renderSize.height

func font(_ size: CGFloat, bold: Bool = true) -> NSFont {
    NSFont(name: bold ? "PingFangSC-Semibold" : "PingFangSC-Regular", size: size)
        ?? NSFont.systemFont(ofSize: size, weight: bold ? .semibold : .regular)
}

func renderCard(_ title: String, _ subtitle: String?) -> CGImage? {
    let img = NSImage(size: NSSize(width: W, height: H))
    img.lockFocus()
    // background
    let bg = NSColor(calibratedRed: 0.043, green: 0.071, blue: 0.125, alpha: 1)
    bg.setFill()
    NSRect(x: 0, y: 0, width: W, height: H).fill()
    // accent glow
    let glow = NSGradient(colors: [NSColor(calibratedRed: 0.11, green: 0.29, blue: 0.55, alpha: 1),
                                   NSColor(calibratedRed: 0.043, green: 0.071, blue: 0.125, alpha: 1)])
    glow?.draw(in: NSRect(x: 0, y: H * 0.45, width: W, height: H * 0.55), angle: -90)

    let titleFont = font(W * 0.075)
    let subFont = font(W * 0.040, bold: false)
    let tAttrs: [NSAttributedString.Key: Any] = [.font: titleFont, .foregroundColor: NSColor.white]
    let sAttrs: [NSAttributedString.Key: Any] = [.font: subFont, .foregroundColor: NSColor(white: 0.82, alpha: 1)]
    let tSize = (title as NSString).size(withAttributes: tAttrs)
    let paragraph = NSMutableParagraphStyle(); paragraph.alignment = .center; paragraph.lineBreakMode = .byWordWrapping
    let tRect = NSRect(x: W * 0.08, y: H * 0.56, width: W * 0.84, height: tSize.height * 2.2)
    var ta = tAttrs; ta[.paragraphStyle] = paragraph
    (title as NSString).draw(in: tRect, withAttributes: ta)
    if let s = subtitle {
        var sa = sAttrs; sa[.paragraphStyle] = paragraph
        let sRect = NSRect(x: W * 0.08, y: H * 0.56 - H * 0.12, width: W * 0.84, height: H * 0.12)
        (s as NSString).draw(in: sRect, withAttributes: sa)
    }
    // PayPal-ish badge line
    let lineColor = NSColor(calibratedRed: 0.0, green: 0.61, blue: 0.87, alpha: 1)
    lineColor.setFill()
    NSRect(x: W * 0.38, y: H * 0.50, width: W * 0.24, height: 6).fill()
    img.unlockFocus()
    return img.cgImage(forProposedRect: nil, context: nil, hints: nil)
}

func renderSubtitle(_ text: String) -> CGImage? {
    let fs = W * 0.042
    let f = font(fs)
    let para = NSMutableParagraphStyle(); para.alignment = .center; para.lineBreakMode = .byWordWrapping
    let attrs: [NSAttributedString.Key: Any] = [.font: f, .foregroundColor: NSColor.white, .paragraphStyle: para]
    let maxW = W * 0.86
    let bounding = (text as NSString).boundingRect(with: NSSize(width: maxW, height: 1000),
                                                   options: [.usesLineFragmentOrigin], attributes: attrs)
    let padX = W * 0.035, padY = H * 0.012
    let bw = min(maxW + padX * 2, W * 0.94), bh = bounding.height + padY * 2
    let img = NSImage(size: NSSize(width: bw, height: bh))
    img.lockFocus()
    let r = NSRect(x: 0, y: 0, width: bw, height: bh)
    NSColor(calibratedRed: 0.02, green: 0.03, blue: 0.06, alpha: 0.82).setFill()
    NSBezierPath(roundedRect: r, xRadius: bh * 0.32, yRadius: bh * 0.32).fill()
    (text as NSString).draw(in: r.insetBy(dx: padX, dy: padY), withAttributes: attrs)
    img.unlockFocus()
    return img.cgImage(forProposedRect: nil, context: nil, hints: nil)
}

func renderHighlight(rect: [Double], label: String?) -> CGImage? {
    guard rect.count == 4 else { return nil }
    let x = rect[0] * W, yTop = rect[1] * H, w = rect[2] * W, h = rect[3] * H
    let y = H - yTop - h  // flip to bottom-left origin
    let img = NSImage(size: NSSize(width: W, height: H))
    img.lockFocus()
    let path = NSBezierPath(roundedRect: NSRect(x: x, y: y, width: w, height: h), xRadius: 18, yRadius: 18)
    NSColor(calibratedRed: 1.0, green: 0.78, blue: 0.15, alpha: 0.14).setFill()
    path.fill()
    NSColor(calibratedRed: 1.0, green: 0.78, blue: 0.15, alpha: 0.95).setStroke()
    path.lineWidth = 5
    path.stroke()
    img.unlockFocus()
    return img.cgImage(forProposedRect: nil, context: nil, hints: nil)
}

let cardImages: [Int: CGImage] = Dictionary(uniqueKeysWithValues: (spec.cards ?? []).enumerated().compactMap { i, c in
    renderCard(c.title, c.subtitle).map { (i, $0) }
})
let cueImages: [Int: (CGImage, CGImage?, [Double]?)] = Dictionary(uniqueKeysWithValues: (spec.cues ?? []).enumerated().compactMap { i, c in
    guard let t = renderSubtitle(c.text) else { return nil }
    let hl = c.rect.flatMap { renderHighlight(rect: $0, label: nil) }
    return (i, (t, hl, c.rect))
})
let bannerImage: CGImage? = spec.banner.flatMap { b -> CGImage? in
    let fs = W * 0.030
    let f = font(fs, bold: false)
    let attrs: [NSAttributedString.Key: Any] = [.font: f, .foregroundColor: NSColor(white: 1, alpha: 0.55)]
    let size = (b as NSString).size(withAttributes: attrs)
    let img = NSImage(size: size)
    img.lockFocus()
    (b as NSString).draw(at: .zero, withAttributes: attrs)
    img.unlockFocus()
    return img.cgImage(forProposedRect: nil, context: nil, hints: nil)
}

// MARK: - video composition
let ciContext = CIContext(options: [.useSoftwareRenderer: false])
let cards = spec.cards ?? []
let cues = spec.cues ?? []

let vcompBase = AVVideoComposition(asset: comp, applyingCIFiltersWithHandler: { request in
    var frame = request.sourceImage
    let t = CMTimeGetSeconds(request.compositionTime)

    // highlight under subtitles
    for (i, cue) in cues.enumerated() where t >= cue.start && t < cue.end {
        if let (_, hl, _) = cueImages[i], let hlImg = hl {
            let ci = CIImage(cgImage: hlImg)
            frame = ci.composited(over: frame)
        }
    }
    // subtitle bar
    for (i, cue) in cues.enumerated() where t >= cue.start && t < cue.end {
        if let (txt, _, _) = cueImages[i] {
            let ci = CIImage(cgImage: txt)
            let scale: CGFloat = 1.0
            let x = (W - ci.extent.width * scale) / 2
            let y = H * 0.045
            frame = ci.transformed(by: CGAffineTransform(translationX: x, y: y))
                .composited(over: frame)
        }
    }
    // full-frame cards
    for (i, card) in cards.enumerated() where t >= card.start && t < card.end {
        if let img = cardImages[i] {
            frame = CIImage(cgImage: img).composited(over: frame)
        }
    }
    // watermark banner (top-left)
    if let b = bannerImage {
        let ci = CIImage(cgImage: b)
        let y = H - ci.extent.height - H * 0.028
        frame = ci.transformed(by: CGAffineTransform(translationX: W * 0.04, y: y)).composited(over: frame)
    }
    request.finish(with: frame, context: ciContext)
})
let vcomp = vcompBase.mutableCopy() as! AVMutableVideoComposition
vcomp.renderSize = renderSize
vcomp.frameDuration = CMTime(value: 1, timescale: 30)

// MARK: - export
let outURL = URL(fileURLWithPath: spec.output)
try? FileManager.default.removeItem(at: outURL)
guard let export = AVAssetExportSession(asset: comp, presetName: AVAssetExportPresetHighestQuality) else { exit(1) }
export.videoComposition = vcomp
export.outputURL = outURL
export.outputFileType = .mp4
export.shouldOptimizeForNetworkUse = true
let sem = DispatchSemaphore(value: 0)
export.exportAsynchronously { sem.signal() }
sem.wait()
if export.status == .completed {
    let size = (try? FileManager.default.attributesOfItem(atPath: spec.output)[.size] as? Int) ?? 0
    print("exported \(spec.output) (\(size ?? 0) bytes)")
} else {
    print("export failed: \(export.error?.localizedDescription ?? "unknown")")
    exit(1)
}
