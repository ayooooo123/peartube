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
    func testMenuConsumesOnlyTheFrontActionAndNeverMinimizesACancelledCountdown() {
        let presentation = TVPlayer()
        presentation.start(sessionID: UUID())
        var actions: [String] = []
        func action(_ name: String) -> () -> Void { { actions.append(name) } }
        presentation.handleExit(chapters: action("chapters"), info: action("info"), hud: action("hud"))
        presentation.handleExit(info: action("info"), hud: action("hud"))
        presentation.handleExit(cancelNextAndStop: action("stop"), scrub: action("scrub"), hud: action("hud"))
        XCTAssertEqual(actions, ["chapters", "info", "stop"])
        XCTAssertFalse(presentation.minimized)

        presentation.handleExit(scrub: action("scrub"), quickSeek: action("seek"), hud: action("hud"))
        presentation.handleExit(quickSeek: action("seek"), skip: action("skip"), hud: action("hud"))
        presentation.handleExit(skip: action("skip"), hud: action("hud"))
        presentation.handleExit(skip: action("skip"))
        XCTAssertEqual(actions, ["chapters", "info", "stop", "scrub", "seek", "hud", "skip"])
        XCTAssertFalse(presentation.minimized)
        presentation.handleExit()
        XCTAssertTrue(presentation.minimized)
        presentation.showControls()
        presentation.handleExit(hud: { XCTFail("Hidden fullscreen controls consumed Menu") })
        XCTAssertTrue(presentation.minimized)
        XCTAssertFalse(presentation.controlsVisible)
    }

    @MainActor
    func testMenuClosesMoreBeforeItHidesTheControls() {
        let presentation = TVPlayer()
        presentation.start(sessionID: UUID())
        var actions: [String] = []
        func action(_ name: String) -> () -> Void { { actions.append(name) } }
        presentation.openMore()
        presentation.handleExit(info: action("sheet"), hud: action("hud"))
        XCTAssertTrue(presentation.moreOpen)
        presentation.handleExit(skip: action("skip"), hud: action("hud"))
        XCTAssertFalse(presentation.moreOpen)
        XCTAssertEqual(actions, ["sheet"])
        presentation.handleExit(skip: action("skip"), hud: action("hud"))
        XCTAssertEqual(actions, ["sheet", "hud"])
        XCTAssertFalse(presentation.minimized)

        presentation.openMore()
        presentation.minimize()
        XCTAssertFalse(presentation.moreOpen)
        presentation.openMore()
        XCTAssertFalse(presentation.moreOpen, "The corner has no More row")
    }

    func testTracksWithTheSameNameGetANumber() {
        XCTAssertEqual(TvPlayerListRow.distinct(["English", "French", "English"]), ["English 1", "French", "English 2"])
        XCTAssertEqual(TvPlayerListRow.distinct([]), [])
    }

    @MainActor
    func testQueueAdvanceKeepsTheCornerUntilTheNextStreamResolvesOrFails() async {
        let model = TvAppModel()
        // Nothing listens on the discard port, so the next episode fails without leaving this machine.
        model.relayUrl = "http://127.0.0.1:9"
        let session = TvPlaybackSession(
            recentWatchId: "test:queue", kind: "catalog", title: "Episode 1", subtitle: "", imdbId: "",
            mediaType: "series", year: nil, season: 1, episode: 1, provider: "", streamUrl: "",
            backdropUrl: "", startPositionMs: 0
        )
        model.startPlaybackSession(session)
        model.videoPresentation.minimize()
        model.videoQueue = (1...2).map {
            TvVideoQueueItem(id: "\($0)", imdbId: "", mediaType: "series", title: "Test", episodeTitle: "",
                             season: 1, episode: $0, backdropUrl: "")
        }
        model.videoQueueIndex = 0

        model.playNextInQueue()
        XCTAssertEqual(model.activePlayback?.id, session.id)
        XCTAssertTrue(model.videoPresentation.minimized)
        XCTAssertTrue(model.playBusy)

        for _ in 0..<200 where model.playBusy { try? await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertFalse(model.playBusy)
        XCTAssertNil(model.activePlayback)
        XCTAssertFalse(model.videoPresentation.minimized)
        XCTAssertTrue(model.noticeIsError)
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
