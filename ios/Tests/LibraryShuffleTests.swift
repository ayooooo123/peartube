import XCTest
@testable import PearTube

final class LibraryShuffleTests: XCTestCase {
    private func entry(_ key: String, album: String, track: Int, saved: Bool = true, locked: Bool = false, stream: Bool = true) -> MediaEntry {
        MediaEntry(
            key: key,
            mediaID: "album:\(album):s01e0\(track)",
            title: "Demo Artist \(album) · Demo Album \(album)",
            size: 1_000,
            local: saved,
            locked: locked,
            streamURL: stream ? "/missing/\(key)" : "",
            seasonNumber: 1,
            episodeNumber: track,
            seriesKey: "album:\(album)",
            music: MusicMeta(title: "Demo \(key)", artist: "Demo Artist \(album)")
        )
    }

    /// Album A is saved. Album B is on other peers, except b1; b2 has no stream URL, like every library track on iOS.
    /// Album C cannot play: one track is locked, the other has neither a stream URL nor the key of a library file.
    private lazy var catalog = LibraryCatalog.build(entries: [
        entry("a1", album: "A", track: 1),
        entry("a2", album: "A", track: 2),
        entry("b1", album: "B", track: 1),
        entry("b2", album: "B", track: 2, saved: false, stream: false),
        entry("c1", album: "C", track: 1, locked: true),
        entry("ext:c2", album: "C", track: 2, stream: false)
    ])

    private func pool(_ section: ListenSection, filter: String = "", savedOnly: Bool = false) -> [String] {
        catalog.shufflePool(for: section, filter: filter, savedOnly: savedOnly).map(\.entry.key).sorted()
    }

    private func rows(_ count: Int) -> [TrackRow] {
        LibraryCatalog.build(entries: (1...count).map { entry("t\($0)", album: "T", track: $0) }).tracks
    }

    private func key(_ outcome: MusicQueueEngine.StepOutcome) -> String? {
        if case .play(let track) = outcome { return track.entry.key }
        return nil
    }

    func testThePoolIsEveryPlayableTrackThatTheSectionLists() {
        for section in [ListenSection.forYou, .albums, .artists, .tracks] {
            XCTAssertEqual(pool(section), ["a1", "a2", "b1", "b2"], section.rawValue)
        }
        XCTAssertEqual(pool(.liked), [])
    }

    func testTheSavedChipNarrowsThePoolToWhatTheSectionLists() {
        XCTAssertEqual(pool(.albums, savedOnly: true), ["a1", "a2"])
        XCTAssertEqual(pool(.artists, savedOnly: true), ["a1", "a2"])
        XCTAssertEqual(pool(.tracks, savedOnly: true), ["a1", "a2", "b1"])
        XCTAssertEqual(pool(.forYou, savedOnly: true), ["a1", "a2", "b1", "b2"])
    }

    func testTheTrackFilterNarrowsOnlyTheTracksSection() {
        XCTAssertEqual(pool(.tracks, filter: "Album B"), ["b1", "b2"])
        XCTAssertEqual(pool(.tracks, filter: "Album B", savedOnly: true), ["b1"])
        XCTAssertEqual(pool(.tracks, filter: "no such track"), [])
        XCTAssertEqual(pool(.albums, filter: "Album B"), ["a1", "a2", "b1", "b2"])
    }

    func testAnEmptyLibraryHasNothingToShuffle() {
        XCTAssertTrue(LibraryCatalog.empty.shufflePool(for: .tracks, filter: "", savedOnly: false).isEmpty)
        var engine = MusicQueueEngine()
        XCTAssertNil(engine.playTrackList([], sourceLabel: "Library", shuffleOn: true))
        XCTAssertFalse(engine.hasQueue)
    }

    func testShuffleStartsAtTheTrackThatTheRandomSourcePutsFirst() {
        var engine = MusicQueueEngine()
        let list = rows(4)
        let first = engine.playTrackList(list, sourceLabel: "Library", shuffleOn: true) { $0 = [2, 0, 3, 1] }
        XCTAssertEqual(first?.entry.key, list[2].entry.key)
        XCTAssertEqual(engine.order, [2, 0, 3, 1])
        XCTAssertTrue(engine.shuffle)

        // A second tap shuffles again and replaces the queue.
        let second = engine.playTrackList(list, sourceLabel: "Library", shuffleOn: true) { $0 = [3, 1, 0, 2] }
        XCTAssertEqual(second?.entry.key, list[3].entry.key)
        XCTAssertEqual(engine.order, [3, 1, 0, 2])
        XCTAssertEqual(engine.index, 0)
    }

    func testOneTrackPlays() {
        var engine = MusicQueueEngine()
        XCTAssertEqual(engine.playTrackList(rows(1), sourceLabel: "Library", shuffleOn: true)?.entry.key, "t1")
        XCTAssertEqual(engine.skipFailedTrack(), .unchanged)
    }

    func testShuffleSkipsAFailedTrackAndStopsWhenAllFail() {
        var engine = MusicQueueEngine()
        _ = engine.playTrackList(rows(3), sourceLabel: "Library", shuffleOn: true) { $0 = [2, 0, 1] }
        engine.repeatMode = .all
        XCTAssertEqual(key(engine.skipFailedTrack()), engine.queue[0].entry.key)
        XCTAssertEqual(key(engine.skipFailedTrack()), engine.queue[1].entry.key)
        XCTAssertEqual(engine.skipFailedTrack(), .unchanged)

        // A track that played makes room for new failures.
        engine.trackPlayed()
        XCTAssertEqual(key(engine.skipFailedTrack()), engine.queue[2].entry.key)
    }

    /// The real player: neither file exists, so both tracks fail. Shuffle goes to the second one, and its error stays.
    @MainActor
    func testThePlayerSkipsATrackThatFailsToOpen() async throws {
        let music = MusicController()
        defer { music.stop() }
        music.playTrackList(rows(2), sourceLabel: "Library", shuffleOn: true)
        for _ in 0..<100 where music.index == 0 || music.errorMessage == nil {
            music.poll()
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertEqual(music.index, 1)
        XCTAssertNotNil(music.errorMessage)
    }

    func testShuffleGivesUpAfterTenFailuresInARow() {
        var engine = MusicQueueEngine()
        _ = engine.playTrackList(rows(30), sourceLabel: "Library", shuffleOn: true)
        var skips = 0
        while key(engine.skipFailedTrack()) != nil, skips < 30 { skips += 1 }
        XCTAssertEqual(skips, 9)
    }

    func testAFailedTrackStaysWhenShuffleIsOff() {
        var engine = MusicQueueEngine()
        _ = engine.playTrackList(rows(3), startIndex: 0, sourceLabel: "Library", shuffleOn: false)
        XCTAssertEqual(engine.skipFailedTrack(), .unchanged)
        XCTAssertEqual(engine.index, 0)
    }
}
