import Combine
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// Play on library entries that are not completely on this device. The app asks the worker first, and the worker
/// answers "play the library entry" or gives an error. On iOS the worker has no HTTP server, so entries have no URL.
@MainActor
final class LibraryPlaybackTests: XCTestCase {
    private var hooks: RuntimeHooks!
    private var model: AppModel!
    private var savedOnboarding: Any?
    private let onboardingKey = "peartube.onboarding.completed"

    private let film = "imdb:tt0111161"
    private let otherFilm = "imdb:tt0068646"
    private let episode = "imdb:tt0903747:s01e02"
    private let song = "album:nocturne:s01e01"

    override func setUp() async throws {
        savedOnboarding = UserDefaults.standard.object(forKey: onboardingKey)
        UserDefaults.standard.removeObject(forKey: onboardingKey)
    }

    override func tearDown() async throws {
        model?.onboardingCompleted = false
        model?.closePlayback()
        model?.music.stop()
        WorkerRPCTransport.current?.close()
        model = nil
        hooks?.remove()
        UserDefaults.standard.set(savedOnboarding, forKey: onboardingKey)
    }

    func testPlayOpensARelayFilmOnceAtTheAskedPosition() async throws {
        try await start(reachable: [film])
        model.play(try entry(film), at: 42_000)
        try await expectOpened(film)
        XCTAssertEqual(Mirror(reflecting: model.player).descendant("pendingPosition") as? Double, 42_000)
    }

    func testPlayOpensAPartlyCachedFilmOnce() async throws {
        try await start(reachable: [film], cachedBytes: 5_000_000)
        model.play(try entry(film))
        try await expectOpened(film)
    }

    func testPlayOpensARelayEpisodeOnce() async throws {
        try await start(reachable: [episode])
        model.play(try entry(episode))
        try await expectOpened(episode)
    }

    func testPlayShowsTheErrorWhenNoPeerHasTheFilm() async throws {
        try await start(reachable: [])
        model.play(try entry(film))
        await settle()
        XCTAssertNil(model.player.entry)
        XCTAssertEqual(model.error, "No streams found")
        try await expectRequests([film])
    }

    func testPlayNextOpensTheRelayFilmOnceAndKeepsTheQueue() async throws {
        try await start(reachable: [film, otherFilm])
        model.play(try entry(film), localOnly: true)
        model.enqueueVideo(VideoQueueItem.fromEntry(try entry(otherFilm)), playNext: true)
        model.playNextInVideoQueue()
        await settle { self.model.player.entry?.mediaID == self.otherFilm }
        XCTAssertEqual(model.player.entry?.mediaID, otherFilm)
        XCTAssertEqual(model.videoQueue.count, 2)
        XCTAssertEqual(model.videoQueueIndex, 1)
        try await expectRequests([otherFilm])
    }

    func testSkippingDuringTheRequestOpensOnlyTheLastFilm() async throws {
        try await start(reachable: [film, otherFilm])
        let items = [try entry(film), try entry(otherFilm)].map { VideoQueueItem.fromEntry($0) }
        model.startVideoQueue(items)
        while !model.externalPlayBusy { await Task.yield() }
        model.playNextInVideoQueue()
        var opened: [String] = []
        let sink = model.player.$entry.sink { if let id = $0?.mediaID { opened.append(id) } }
        await settle()
        sink.cancel()
        XCTAssertEqual(opened, [otherFilm])
        XCTAssertEqual(model.videoQueueIndex, 1)
        XCTAssertFalse(model.externalPlayBusy)
    }

    func testContinueWatchingOpensARelayFilmOnce() async throws {
        try await start(reachable: [film])
        model.playRecentWatch(RecentWatchItem(id: film, kind: "library", title: "Film", entryKey: "key-\(film)"))
        try await expectOpened(film)
    }

    func testASearchedTitleOpensTheRelayFilmOnce() async throws {
        try await start(reachable: [film])
        await model.playAnyTitle(id: film, imdbId: "tt0111161", title: "Film")
        try await expectOpened(film)
    }

    func testAnOpenedLinkPlaysTheRelayFilmOnce() async throws {
        try await start(reachable: [film])
        await model.openURI("peartube://watch/film")
        try await expectOpened(film)
    }

    func testARelayTrackPlaysInTheMusicPlayer() async throws {
        try await start(reachable: [])
        XCTAssertTrue(try entry(song).playable)
        model.play(try entry(song))
        await settle { self.model.music.audioPlayer.entry != nil }
        XCTAssertEqual(model.music.audioPlayer.entry?.mediaID, song)
        XCTAssertNil(model.player.entry)
        XCTAssertNil(model.error)
        try await expectRequests([])
    }

    // MARK: Helpers

    private func start(reachable: [String], cachedBytes: Int = 0) async throws {
        var rows: [[String: Any]] = [film, otherFilm, episode, song].map {
            ["key": "key-\($0)", "id": $0, "title": "Title \($0)", "size": 20_000_000, "cachedBytes": cachedBytes, "streamUrl": ""]
        }
        rows[2].merge(["season": 1, "episode": 2, "seriesKey": "imdb:tt0903747"]) { $1 }
        rows[3].merge(["season": 1, "episode": 1, "seriesKey": "album:nocturne"]) { $1 }
        hooks = try RuntimeHooks(script: try FakeWorker.library(rows, reachable: reachable))
        model = AppModel()
        await wait { !self.model.busy }
        model.onboardingCompleted = false
        await model.start()
        XCTAssertEqual(model.entries.count, 4)
    }

    private func entry(_ id: String) throws -> MediaEntry {
        try XCTUnwrap(model.entries.first { $0.mediaID == id })
    }

    private func expectOpened(_ id: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        await settle()
        XCTAssertEqual(model.player.entry?.mediaID, id, file: file, line: line)
        XCTAssertNil(model.error, file: file, line: line)
        try await expectRequests([id], file: file, line: line)
    }

    /// The requests that the worker got. More than one for a single Play means that the app goes round in a loop.
    private func expectRequests(_ ids: [String], file: StaticString = #filePath, line: UInt = #line) async throws {
        let status = try await XCTUnwrap(WorkerRPCTransport.current).controlCall("status") as? [String: Any]
        XCTAssertEqual(status?["playRequestCount"] as? Int, ids.count, "Play requests to the worker", file: file, line: line)
        XCTAssertEqual(status?["playRequests"] as? [String], ids, file: file, line: line)
    }

    /// Waits for the player or an error, and then a moment longer, so that a second round would show.
    private func settle(_ done: (() -> Bool)? = nil) async {
        await wait(done ?? { self.model.player.entry != nil || self.model.error != nil })
        try? await Task.sleep(for: .milliseconds(300))
    }

    private func wait(_ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(5)
        while !condition() && Date() < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    }
}
