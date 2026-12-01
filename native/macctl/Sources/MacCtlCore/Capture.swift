import Foundation

/// The size of a screenshot meant for a model. A provider that resizes the image before its model sees it would
/// make every x/y the model reads off it point somewhere else (a click 5–15 % off). So the image is made small
/// enough that none of them does: Claude keeps images up to 1568 px on the long edge and about 1.15 megapixels,
/// OpenAI's high detail brings the short edge down to 768 px. 1280 px on the long edge and 768 on the short one
/// (Anthropic's and OpenAI's computer-use references use 1024×768 to 1280×800) satisfy both and stay readable.
public enum CaptureSize {
    public static let maxLongEdge = 1280
    public static let maxShortEdge = 768
    public static let maxPixels = 1_150_000

    /// Pixel size for a capture of `width`×`height` points at `pixelScale` pixels per point. `maxWidth` 0 means full
    /// resolution (a file for a person, not for a model); any other value also caps the width.
    public static func fit(width: Double, height: Double, pixelScale: Double, maxWidth: Int) -> (width: Int, height: Int) {
        let s = max(1, pixelScale.isFinite ? pixelScale : 1)
        let w = max(1, width * s)
        let h = max(1, height * s)
        guard maxWidth > 0 else { return (Int(w.rounded()), Int(h.rounded())) }
        let long = max(w, h)
        let short = min(w, h)
        let f = min(1, Double(maxWidth) / w, Double(maxLongEdge) / long, Double(maxShortEdge) / short, (Double(maxPixels) / (w * h)).squareRoot())
        // Rounded down: never a pixel over a limit.
        return (max(1, Int((w * f).rounded(.down))), max(1, Int((h * f).rounded(.down))))
    }
}
