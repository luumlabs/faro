import XCTest
import CoreGraphics
import CoreText
import ImageIO
@testable import MacCtlCore

final class LiveFrameImageTests: XCTestCase {
    /// A made-up app window (nothing of hers): a rounded window with transparent corners, a title bar, a sidebar, lines
    /// of text and a few coloured controls, at the size the live view captures (1280 px wide).
    func window(width: Int = 1280, height: Int = 800) -> CGImage {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let all = CGRect(x: 0, y: 0, width: width, height: height)
        context.addPath(CGPath(roundedRect: all, cornerWidth: 24, cornerHeight: 24, transform: nil))
        context.clip()
        context.setFillColor(CGColor(red: 0.98, green: 0.97, blue: 0.95, alpha: 1)); context.fill(all)
        context.setFillColor(CGColor(red: 0.90, green: 0.89, blue: 0.87, alpha: 1)); context.fill(CGRect(x: 0, y: height - 52, width: width, height: 52))
        context.setFillColor(CGColor(red: 0.93, green: 0.92, blue: 0.90, alpha: 1)); context.fill(CGRect(x: 0, y: 0, width: 260, height: height - 52))
        for (i, color) in [(0.2, 0.45, 0.8), (0.85, 0.3, 0.25), (0.25, 0.65, 0.4)].enumerated() {
            context.setFillColor(CGColor(red: color.0, green: color.1, blue: color.2, alpha: 1))
            context.fillEllipse(in: CGRect(x: 20 + i * 24, y: height - 36, width: 14, height: 14))
            context.fill(CGRect(x: 300 + i * 220, y: 120, width: 180, height: 44))
        }
        // A picture on the page (an avatar, a photo, a shaded chart): gradients and grain, deterministic. Flat areas alone
        // make a PNG small; real windows rarely are.
        var seed: UInt32 = 12345
        for px in 0..<440 where width >= 1000 {
            for py in 0..<280 {
                seed = seed &* 1664525 &+ 1013904223
                let grain = Double((seed >> 24) % 20) / 255 - 0.04
                let r = 0.25 + 0.5 * Double(px) / 440 + grain, g = 0.35 + 0.4 * Double(py) / 280 + grain, b = 0.6 - 0.3 * Double(px) / 440 + grain
                context.setFillColor(CGColor(red: r, green: g, blue: b, alpha: 1))
                context.fill(CGRect(x: 800 + px, y: 200 + py, width: 1, height: 1))
            }
        }
        let font = CTFontCreateWithName("Helvetica" as CFString, 15, nil)
        for line in 0..<28 {
            let text = "Row \(line + 1)  The quarterly summary reads 4,\(100 + line * 37) items shipped, 12 open and 3 late"
            let attributed = NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: CGColor(red: 0.12, green: 0.12, blue: 0.14, alpha: 1)])
            context.textPosition = CGPoint(x: 290, y: CGFloat(height - 110 - line * 22))
            CTLineDraw(CTLineCreateWithAttributedString(attributed), context)
        }
        return context.makeImage()!
    }

    func decode(_ data: Data) -> CGImage? {
        CGImageSourceCreateWithData(data as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
    }

    func pixel(_ image: CGImage, _ x: Int, _ y: Int) -> (r: Int, g: Int, b: Int) {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        var rgba = [UInt8](repeating: 0, count: 4)
        let context = CGContext(data: &rgba, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.draw(image, in: CGRect(x: -x, y: -(image.height - 1 - y), width: image.width, height: image.height))
        return (Int(rgba[0]), Int(rgba[1]), Int(rgba[2]))
    }

    func testAFrameIsAJpegThatKeepsItsSize() throws {
        let encoded = try XCTUnwrap(LiveFrameImage.encode(window()))
        XCTAssertEqual(encoded.mime, "image/jpeg")
        XCTAssertEqual(Array(encoded.data.prefix(3)), [0xFF, 0xD8, 0xFF])
        let back = try XCTUnwrap(decode(encoded.data))
        // The picture's size is what a tap's position is read against: it never changes.
        XCTAssertEqual(back.width, 1280)
        XCTAssertEqual(back.height, 800)
    }

    func testAJpegIsAFractionOfTheLosslessPng() throws {
        let image = window()
        let png = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(png, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        let jpeg = try XCTUnwrap(LiveFrameImage.encode(image)).data
        print("live frame fixture \(image.width)x\(image.height): png \(png.length) bytes, jpeg \(jpeg.count) bytes (\(Int(Double(jpeg.count) / Double(png.length) * 100)) %)")
        XCTAssertLessThan(jpeg.count * 2, png.length, "at least half the bytes of the PNG")
        XCTAssertLessThan(LiveFrameImage.encode(image, quality: 0.3)!.data.count, jpeg.count)
    }

    func testTransparentCornersAreWhiteNotBlack() throws {
        let image = window()
        // The corner of the window is transparent in the capture; a JPEG has no transparency.
        let back = try XCTUnwrap(decode(try XCTUnwrap(LiveFrameImage.encode(image)).data))
        let corner = pixel(back, 1, 1)
        XCTAssertGreaterThan(corner.r + corner.g + corner.b, 3 * 235, "white, not black")
        // The window's own pixels are those of the window (within JPEG's error).
        let inside = pixel(back, 640, 400), before = pixel(image, 640, 400)
        XCTAssertLessThan(abs(inside.r - before.r) + abs(inside.g - before.g) + abs(inside.b - before.b), 30)
    }

    func testTheTypeTheFrameSaysIsTheTypeOfItsBytes() throws {
        for image in [window(), window(width: 3, height: 3), window(width: 1, height: 1)] {
            let encoded = try XCTUnwrap(LiveFrameImage.encode(image))
            let signature: [UInt8] = encoded.mime == "image/jpeg" ? [0xFF, 0xD8, 0xFF] : [137, 80, 78, 71]
            XCTAssertEqual(Array(encoded.data.prefix(signature.count)), signature)
        }
    }
}
