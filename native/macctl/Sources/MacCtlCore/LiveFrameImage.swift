import Foundation
import CoreGraphics
import ImageIO

/// How a frame of the person's live view of the Mac is encoded (Sources/macctl/Live.swift). A window repaints about
/// every 0.7 s for every device watching, and a lossless PNG of it is large; a JPEG of the same picture is a fraction
/// of that and, at this quality, as readable as the window itself. The frame says its own type (`mime`), so what shows
/// it never assumes one.
public enum LiveFrameImage {
    public struct Encoded {
        public let data: Data
        public let mime: String
    }

    /// JPEG quality of a live frame (0...1).
    public static let jpegQuality = 0.65

    /// The picture as a JPEG, or as a PNG where a JPEG cannot be made. JPEG has no transparency: a window's rounded
    /// corners and soft edges are drawn over white first, so they do not turn out black. Nil when neither encodes.
    public static func encode(_ image: CGImage, quality: Double = jpegQuality) -> Encoded? {
        if let flat = flattened(image), let data = write(flat, type: "public.jpeg", quality: quality) { return Encoded(data: data, mime: "image/jpeg") }
        return write(image, type: "public.png", quality: nil).map { Encoded(data: $0, mime: "image/png") }
    }

    /// The same pixels, opaque, over white.
    static func flattened(_ image: CGImage) -> CGImage? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        let rect = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(rect)
        context.draw(image, in: rect)
        return context.makeImage()
    }

    private static func write(_ image: CGImage, type: String, quality: Double?) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, type as CFString, 1, nil) else { return nil }
        let options: CFDictionary? = quality.map { [kCGImageDestinationLossyCompressionQuality: $0] as CFDictionary }
        CGImageDestinationAddImage(destination, image, options)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
}
