import AVFoundation
import SwiftUI
import TVPlayerUI
import UIKit
import XCTest

final class TVPlayerStageTests: XCTestCase {
    @MainActor
    func testFullMiniFullKeepsOneVideoLayerBoundToTheSamePlayer() throws {
        try checkLayerJourney(rtlBuffering: false)
    }

    @MainActor
    func testBufferingWithLargeTypeInRightToLeftLayoutKeepsTheSameLayerOnTheLeft() throws {
        try checkLayerJourney(rtlBuffering: true)
    }

    @MainActor
    private func checkLayerJourney(rtlBuffering: Bool) throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousKeyWindow = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let player = AVPlayer()
        let presentation = TVPlayer()
        presentation.start(sessionID: UUID())
        let stage = TVPlayerStage(
            presentation: presentation,
            player: player,
            title: "A long title that should fit in the corner without pushing the playback controls off screen",
            playing: false,
            buffering: rtlBuffering,
            positionMs: 45_000,
            durationMs: 0,
            obscured: false,
            onToggle: { XCTFail("Changing layout must not toggle playback") },
            onClose: { XCTFail("Changing layout must not close the player") }
        ) {
            Text("Paused").foregroundStyle(.white)
        }
        let host = UIHostingController(rootView: stage
            .environment(\.layoutDirection, rtlBuffering ? .rightToLeft : .leftToRight)
            .environment(\.dynamicTypeSize, rtlBuffering ? .accessibility3 : .large)
            .background(Color(white: 0.18)).ignoresSafeArea())
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKey()
        }

        func videoLayers() -> [AVPlayerLayer] {
            var result = [AVPlayerLayer]()
            func collect(_ layer: CALayer) {
                if let video = layer as? AVPlayerLayer { result.append(video) }
                for child in layer.sublayers ?? [] { collect(child) }
            }
            collect(window.layer)
            return result
        }

        func frame(of layer: AVPlayerLayer) -> CGRect {
            layer.convert(layer.bounds, to: window.layer)
        }

        func snapshot(_ name: String, minimized: Bool) throws -> AVPlayerLayer {
            // Wait for SwiftUI to apply the new geometry, not a fixed animation delay.
            let laidOut = expectation(for: NSPredicate { _, _ in
                window.layoutIfNeeded()
                guard let layer = videoLayers().first else { return false }
                let video = frame(of: layer)
                if !minimized { return video.integral == window.bounds.integral }
                let trailing = rtlBuffering ? video.midX < window.bounds.midX : video.midX > window.bounds.midX
                return !video.isEmpty && trailing && video.midY > window.bounds.midY
            }, evaluatedWith: window)
            wait(for: [laidOut], timeout: 3)

            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                XCTAssertTrue(window.drawHierarchy(in: window.bounds, afterScreenUpdates: true))
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)

            let layers = videoLayers()
            XCTAssertEqual(layers.count, 1, "Unexpected video layer count in \(name)")
            let layer = try XCTUnwrap(layers.first)
            XCTAssertTrue(layer.player === player)
            XCTAssertEqual(layer.videoGravity, .resizeAspect)
            XCTAssertNil(player.currentItem)
            return layer
        }

        let original = try snapshot("tv-full", minimized: false)
        let fullFrame = frame(of: original)
        presentation.minimize()
        presentation.showControls()
        let mini = try snapshot(rtlBuffering ? "tv-mini-rtl-buffering" : "tv-mini-controls-long-title-unknown-duration", minimized: true)
        XCTAssertTrue(mini === original)
        let miniFrame = frame(of: mini)
        XCTAssertTrue(fullFrame.contains(miniFrame))
        XCTAssertLessThan(miniFrame.width, fullFrame.width)
        XCTAssertLessThan(miniFrame.height, fullFrame.height)

        presentation.expand()
        let restored = try snapshot("tv-expanded", minimized: false)
        XCTAssertTrue(restored === original)
        XCTAssertEqual(frame(of: restored), fullFrame)
        XCTAssertFalse(presentation.controlsVisible)
    }
}
