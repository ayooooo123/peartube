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

    private func rows(_ count: Int) -> [TrackRow] {
        LibraryCatalog.build(entries: (1...count).map { entry("t\($0)", album: "T", track: $0) }).tracks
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

}
