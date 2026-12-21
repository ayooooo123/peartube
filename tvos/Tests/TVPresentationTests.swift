import AVFoundation
import Combine
import TVPlayerUI
import XCTest
@testable import PearTubeTV

final class TVPresentationTests: XCTestCase {
    @MainActor
    func testDismissingControlsReturnsToBrowsingWithoutExpanding() {
        let presentation = TVPlayer()
        presentation.start(sessionID: UUID())
        presentation.minimize()
        XCTAssertTrue(presentation.minimized)
        XCTAssertFalse(presentation.controlsVisible)

        presentation.showControls()
        XCTAssertTrue(presentation.controlsVisible)
        presentation.dismissControls()
        XCTAssertTrue(presentation.minimized)
        XCTAssertFalse(presentation.controlsVisible)

        presentation.showControls()
        presentation.expand()
        XCTAssertFalse(presentation.minimized)
        XCTAssertFalse(presentation.controlsVisible)
        presentation.minimize()
        XCTAssertFalse(presentation.controlsVisible)
    }

    @MainActor
    func testRepeatedStartAndMiniRequestsDoNotDisturbFocusedControls() {
        let presentation = TVPlayer()
        let sessionID = UUID()
        presentation.start(sessionID: sessionID)
        presentation.minimize()
        presentation.showControls()

        var changes = 0
        let observation = presentation.objectWillChange.sink { changes += 1 }
        defer { observation.cancel() }
        presentation.start(sessionID: sessionID)
        presentation.minimize()
        presentation.showControls()
        XCTAssertTrue(presentation.minimized)
        XCTAssertTrue(presentation.controlsVisible)
        XCTAssertEqual(changes, 0)
    }

    @MainActor
    func testReplacementStartsFullscreenAndRejectsLateMiniControls() {
        let presentation = TVPlayer()
        presentation.start(sessionID: UUID())
        presentation.minimize()
        presentation.showControls()
        let delayedRequest = presentation.showControls

        let replacement = UUID()
        presentation.start(sessionID: replacement)
        XCTAssertFalse(presentation.minimized)
        XCTAssertFalse(presentation.controlsVisible)
        delayedRequest()
        XCTAssertFalse(presentation.controlsVisible)

        presentation.minimize()
        presentation.start(sessionID: replacement)
        XCTAssertTrue(presentation.minimized)
        XCTAssertFalse(presentation.controlsVisible)
    }

    @MainActor
    func testPauseRetainsTheCurrentItemAndStopReleasesIt() {
        let controller = TvPlayerController()
        let item = AVPlayerItem(asset: AVMutableComposition())
        controller.player.replaceCurrentItem(with: item)
        controller.pause()
        XCTAssertFalse(controller.isPlaying)
        XCTAssertTrue(controller.player.currentItem === item)

        controller.stop()
        XCTAssertNil(controller.player.currentItem)
        XCTAssertFalse(controller.isPlaying)
    }
}
