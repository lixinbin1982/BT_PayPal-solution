import AVFoundation
import AppKit

// usage: vframes <video> <outDir> <stepSeconds>
let a = CommandLine.arguments
guard a.count >= 4 else { print("usage: vframes <video> <outDir> <step>"); exit(1) }
let url = URL(fileURLWithPath: a[1])
let dir = a[2]
let step = Double(a[3]) ?? 1
try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
let asset = AVURLAsset(url: url)
let dur = CMTimeGetSeconds(asset.duration)
let gen = AVAssetImageGenerator(asset: asset)
gen.appliesPreferredTrackTransform = true
gen.requestedTimeToleranceBefore = CMTime(seconds: 0.15, preferredTimescale: 600)
gen.requestedTimeToleranceAfter = CMTime(seconds: 0.15, preferredTimescale: 600)
var t = 0.0
while t < dur {
    let time = CMTime(seconds: t, preferredTimescale: 600)
    if let img = try? gen.copyCGImage(at: time, actualTime: nil) {
        let rep = NSBitmapImageRep(cgImage: img)
        if let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.6]) {
            let name = String(format: "%@/f%06.1f.jpg", dir, t)
            try? data.write(to: URL(fileURLWithPath: name))
        }
    }
    t += step
}
print("duration=\(String(format: "%.2f", dur)) frames in \(dir)")
