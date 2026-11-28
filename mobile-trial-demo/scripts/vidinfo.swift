import AVFoundation
import AppKit

let args = CommandLine.arguments
guard args.count >= 2 else { print("usage: vidinfo <video> [frameTime...]"); exit(1) }
let asset = AVURLAsset(url: URL(fileURLWithPath: args[1]))
let dur = CMTimeGetSeconds(asset.duration)
let track = asset.tracks(withMediaType: .video).first
print("duration=\(String(format: "%.2f", dur))s size=\(track.map { "\(Int($0.naturalSize.width))x\(Int($0.naturalSize.height))" } ?? "?") fps=\(track.map { String(format: "%.1f", $0.nominalFrameRate) } ?? "?")")
if args.count > 2 {
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.requestedTimeToleranceBefore = .zero
    gen.requestedTimeToleranceAfter = .zero
    for (i, t) in args.dropFirst(2).enumerated() {
        let time = CMTime(seconds: Double(t) ?? 0, preferredTimescale: 600)
        do {
            let img = try gen.copyCGImage(at: time, actualTime: nil)
            let rep = NSBitmapImageRep(cgImage: img)
            if let data = rep.representation(using: .png, properties: [:]) {
                let out = "/tmp/frame-\(i).png"
                try data.write(to: URL(fileURLWithPath: out))
                print("frame \(t)s -> \(out)")
            }
        } catch { print("frame \(t)s failed: \(error.localizedDescription)") }
    }
}
