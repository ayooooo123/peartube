import XCTest
@testable import PearTube

/// The saved queue comes back after a vault unlock, although the first list still shows every song as locked.
@MainActor
final class MusicResumeAfterUnlockTests: XCTestCase {
    private func catalog(_ tracks: [Int], locked: Bool = false) -> LibraryCatalog {
        LibraryCatalog.build(entries: tracks.map { track in
            MediaEntry(
                key: "t\(track)",
                mediaID: "album:T:s01e0\(track)",
                title: "Demo Artist · Demo Album",
                size: 1_000,
                local: true,
                locked: locked,
                streamURL: locked ? "" : "/missing/t\(track)",
                seasonNumber: 1,
                episodeNumber: track,
                seriesKey: "album:T",
                music: MusicMeta(title: "Demo \(track)", artist: "Demo Artist")
            )
        })
    }

    private var saved: PersistedMusicState {
        var state = PersistedMusicState()
        state.queueKeys = ["t1", "t2", "t3"]
        state.order = [2, 1, 0]
        state.index = 1
        state.positionMs = 42_000
        state.updatedAt = 100
        return state
    }

    private func playOrder(_ music: MusicController) -> [String] {
        music.order.map { music.queue[$0].entry.key }
    }

    private func assertRestored(_ music: MusicController) {
        XCTAssertEqual(playOrder(music), ["t3", "t2", "t1"])
        XCTAssertEqual(music.currentTrack?.entry.key, "t2")
        XCTAssertEqual(music.positionMs, 42_000)
        XCTAssertFalse(music.isPlaying)
    }

    func testTheSyncedQueueComesBackWhenTheUnlockedListFollowsTheLockedOne() {
        let music = MusicController()
        music.applySyncedState(saved, catalog: catalog([1, 2, 3], locked: true))
        XCTAssertNil(music.currentTrack, "a locked list gives out no song")
        music.restoreIfNeeded(catalog: catalog([1, 2, 3]))
        assertRestored(music)
    }

    func testAListThatArrivesInPartsBringsTheWholeQueueBack() {
        let music = MusicController()
        music.loadPersisted(saved)
        music.restoreIfNeeded(catalog: catalog([1]))
        XCTAssertEqual(music.positionMs, 0, "the saved position belongs to t2, not to t1")
        music.restoreIfNeeded(catalog: catalog([1, 2, 3]))
        assertRestored(music)
    }

    func testADeletedSongStaysOut() {
        let music = MusicController()
        music.loadPersisted(saved)
        music.restoreIfNeeded(catalog: catalog([2, 3]))
        XCTAssertEqual(playOrder(music), ["t3", "t2"])
        XCTAssertEqual(music.currentTrack?.entry.key, "t2")
        XCTAssertEqual(music.positionMs, 42_000)
    }

    func testAStoppedQueueDoesNotComeBack() {
        let music = MusicController()
        music.loadPersisted(saved)
        music.restoreIfNeeded(catalog: catalog([1, 2]))
        music.stop()
        music.restoreIfNeeded(catalog: catalog([1, 2, 3]))
        XCTAssertNil(music.currentTrack)
    }
}
