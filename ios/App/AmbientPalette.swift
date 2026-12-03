import SwiftUI
import UIKit

struct PTShowAtmosphere: Sendable {
    let ambientGlow: Color
    let tintedCanvas: Color
    let subtleAccent: Color

    static let defaultValue = PTShowAtmosphere(
        ambientGlow: PTColor.brand.opacity(0.18),
        tintedCanvas: PTColor.bg,
        subtleAccent: PTColor.pearl
    )
}

private final class PTAtmosphereBox: NSObject {
    let atmosphere: PTShowAtmosphere
    init(_ atmosphere: PTShowAtmosphere) { self.atmosphere = atmosphere }
}

private final class PTAtmosphereCache: @unchecked Sendable {
    static let shared = PTAtmosphereCache()
    private let cache: NSCache<NSString, PTAtmosphereBox> = {
        let c = NSCache<NSString, PTAtmosphereBox>()
        c.countLimit = 64
        return c
    }()

    func get(_ key: String) -> PTShowAtmosphere? {
        cache.object(forKey: key as NSString)?.atmosphere
    }

    func set(_ key: String, value: PTShowAtmosphere) {
        cache.setObject(PTAtmosphereBox(value), forKey: key as NSString)
    }
}

/// Zero-dependency OLED-safe ambient color extractor from show/album artwork.
/// Downsamples to 24x14 in CoreGraphics and clamps lightness tightly so dark mode
/// breathes with the film's grade while preserving crisp legibility.
func ptExtractShowAtmosphere(cacheKey: String, image: UIImage?) async -> PTShowAtmosphere {
    guard !cacheKey.isEmpty, let cgImage = image?.cgImage else { return .defaultValue }
    if let cached = PTAtmosphereCache.shared.get(cacheKey) { return cached }

    let computed: PTShowAtmosphere = await Task.detached(priority: .utility) {
        let width = 24
        let height = 14
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return .defaultValue
        }
        ctx.interpolationQuality = .low
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

        var hueWeights = [Double](repeating: 0, count: 30)
        for i in stride(from: 0, to: pixels.count, by: 4) {
            let a = Double(pixels[i + 3]) / 255.0
            if a < 0.70 { continue }
            let r = Double(pixels[i]) / 255.0
            let g = Double(pixels[i + 1]) / 255.0
            let b = Double(pixels[i + 2]) / 255.0
            let maxV = max(r, max(g, b))
            let minV = min(r, min(g, b))
            let delta = maxV - minV
            let sat = maxV > 0 ? delta / maxV : 0
            if sat < 0.16 || maxV < 0.16 || maxV > 0.94 || delta <= 0.001 { continue }

            var hueDeg: Double
            if maxV == r {
                hueDeg = 60.0 * (((g - b) / delta).truncatingRemainder(dividingBy: 6.0))
            } else if maxV == g {
                hueDeg = 60.0 * (((b - r) / delta) + 2.0)
            } else {
                hueDeg = 60.0 * (((r - g) / delta) + 4.0)
            }
            if hueDeg < 0 { hueDeg += 360.0 }
            let bin = min(max(Int(hueDeg / 12.0), 0), 29)
            let midBonus = 1.0 - abs(maxV - 0.55)
            hueWeights[bin] += sat * sat * (0.4 + midBonus)
        }

        var bestBin = -1
        var bestWeight = 0.0
        for i in 0..<hueWeights.count where hueWeights[i] > bestWeight {
            bestWeight = hueWeights[i]
            bestBin = i
        }
        guard bestBin >= 0, bestWeight >= 0.25 else { return .defaultValue }

        let hue = Double(bestBin) * 12.0 + 6.0
        let tintedCanvas = Color.hsl(hue: hue, saturation: 0.34, lightness: 0.055)
        let glow = Color.hsl(hue: hue, saturation: 0.58, lightness: 0.44).opacity(0.22)
        let softAccent = Color.hsl(hue: hue, saturation: 0.45, lightness: 0.78)
        return PTShowAtmosphere(ambientGlow: glow, tintedCanvas: tintedCanvas, subtleAccent: softAccent)
    }.value

    PTAtmosphereCache.shared.set(cacheKey, value: computed)
    return computed
}
