import Combine
import Network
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
    private let savedFilm = "imdb:tt0050083"
    private let savedEpisode = "imdb:tt0903747:s01e01"
    private let lockedFilm = "imdb:tt0060196"
    private let filmWithoutKey = "imdb:tt0108052"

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
        try await waitForWorker("playRequestCount", 1)
        model.playNextInVideoQueue()
        var opened: [String] = []
        let sink = model.player.$entry.sink { if let id = $0?.mediaID { opened.append(id) } }
        await settle { self.model.player.entry?.mediaID == self.otherFilm }
        sink.cancel()
        XCTAssertEqual(opened, [otherFilm])
        XCTAssertEqual(model.videoQueueIndex, 1)
        XCTAssertFalse(model.externalPlayBusy)
    }

    // MARK: One play request at a time, the last one

    func testPlayWorksAfterThePlayerWasClosedDuringAQueueRequest() async throws {
        try await start(reachable: [film, otherFilm])
        try await startQueue()
        model.closePlayback()
        XCTAssertFalse(model.externalPlayBusy)
        try await waitForAnswer()
        XCTAssertFalse(model.externalPlayBusy)
        XCTAssertNil(model.player.entry)

        model.play(try entry(otherFilm))
        await settle()
        XCTAssertEqual(model.player.entry?.mediaID, otherFilm)
        XCTAssertFalse(model.externalPlayBusy)
        try await expectRequests([film, otherFilm])
    }

    func testClosingThePlayerDropsTheRequestForTheNextFilm() async throws {
        try await start(reachable: [film])
        model.play(try entry(savedFilm))
        model.play(try entry(film))
        try await waitForWorker("playRequestCount", 1)
        model.closePlayback()
        try await waitForAnswer()
        XCTAssertNil(model.player.entry)
        XCTAssertFalse(model.externalPlayBusy)
    }

    func testALateQueueAnswerDoesNotReplaceASavedFilm() async throws {
        try await expectLateQueueAnswerIsIgnored(after: savedFilm)
    }

    func testALateQueueAnswerDoesNotReplaceASavedEpisode() async throws {
        try await expectLateQueueAnswerIsIgnored(after: savedEpisode)
    }

    func testALateQueueAnswerDoesNotReplaceTheEpisodeThatWasChosenNext() async throws {
        try await start(reachable: [film, otherFilm, episode])
        try await startQueue()
        model.play(try entry(episode))
        try await expectOnlyTheLastRequestCounts(opens: episode, requests: [film, episode])
    }

    func testTheLastOfTwoFilmsOpens() async throws {
        try await start(reachable: [film, otherFilm])
        model.play(try entry(film))
        try await waitForWorker("playRequestCount", 1)
        model.play(try entry(otherFilm))
        try await expectOnlyTheLastRequestCounts(opens: otherFilm, requests: [film, otherFilm])
    }

    func testTheErrorOfAnEarlierRequestIsNotShown() async throws {
        try await start(reachable: [otherFilm])
        model.play(try entry(film))
        try await waitForWorker("playRequestCount", 1)
        model.play(try entry(otherFilm))
        try await expectOnlyTheLastRequestCounts(opens: otherFilm, requests: [film, otherFilm])
    }

    // MARK: Answers that cannot play

    func testAnAnswerWithoutAStreamAndAKeyShowsAnError() async throws {
        try await start(reachable: [filmWithoutKey])
        await model.playAnyTitle(id: filmWithoutKey, title: "Film")
        XCTAssertNil(model.player.entry)
        XCTAssertEqual(model.error, "PearTube entry has no playable stream URL")
    }

    func testAnAnswerThatIsLockedAsksForThePass() async throws {
        try await start(reachable: [lockedFilm])
        await model.playAnyTitle(id: lockedFilm, title: "Film")
        XCTAssertNil(model.player.entry)
        XCTAssertEqual(model.error?.hasPrefix("Subscriber pass needed"), true, model.error ?? "no error")
    }

    // MARK: Every way to a relay film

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

    // MARK: Cast to a TV of the list "PearTube TVs" that is not paired

    func testALibraryFilmCastsToATvOnThisNetwork() async throws {
        try await start(reachable: [])
        let tv = try await LanTv()
        defer { tv.stop() }
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertNil(model.error)
        XCTAssertEqual(tv.loads.map { $0["entryKey"] as? String }, ["key-\(film)"])
    }

    func testALibraryTrackCastsToATvOnThisNetwork() async throws {
        try await start(reachable: [])
        let tv = try await LanTv()
        defer { tv.stop() }
        model.chooseCastMusic(try XCTUnwrap(model.catalog.trackRow(forKey: "key-\(song)")))
        await model.castToLanTv(tv.device)
        XCTAssertNil(model.error)
        XCTAssertEqual(tv.loads.map { $0["entryKey"] as? String }, ["key-\(song)"])
    }

    // MARK: Helpers

    private func start(reachable: [String], cachedBytes: Int = 0) async throws {
        var rows: [[String: Any]] = [film, otherFilm, episode, song, savedFilm, savedEpisode, lockedFilm, filmWithoutKey].map {
            ["key": "key-\($0)", "id": $0, "title": "Title \($0)", "size": 20_000_000, "cachedBytes": cachedBytes, "streamUrl": ""]
        }
        rows[2].merge(["season": 1, "episode": 2, "seriesKey": "imdb:tt0903747"]) { $1 }
        rows[3].merge(["season": 1, "episode": 1, "seriesKey": "album:nocturne"]) { $1 }
        rows[4]["local"] = true
        rows[5].merge(["season": 1, "episode": 1, "seriesKey": "imdb:tt0903747", "local": true]) { $1 }
        rows[6]["locked"] = true
        rows[7]["key"] = ""
        hooks = try RuntimeHooks(script: try FakeWorker.library(rows, reachable: reachable))
        model = AppModel()
        await wait { !self.model.busy }
        model.onboardingCompleted = false
        await model.start()
        XCTAssertEqual(model.entries.count, 7, "All rows but the one without a key")
    }

    /// Starts a queue of two relay films, and returns when the worker has the request for the first one.
    private func startQueue() async throws {
        model.startVideoQueue([try entry(film), try entry(otherFilm)].map { VideoQueueItem.fromEntry($0) })
        try await waitForWorker("playRequestCount", 1)
    }

    private func expectLateQueueAnswerIsIgnored(after saved: String) async throws {
        try await start(reachable: [film, otherFilm])
        try await startQueue()
        model.play(try entry(saved))
        XCTAssertEqual(model.player.entry?.mediaID, saved)
        try await waitForAnswer()
        XCTAssertEqual(model.player.entry?.mediaID, saved)
        XCTAssertFalse(model.externalPlayBusy)

        model.play(try entry(otherFilm))
        await settle { self.model.player.entry?.mediaID == self.otherFilm }
        XCTAssertEqual(model.player.entry?.mediaID, otherFilm)
    }

    /// The first answer comes long before the second one. It must neither open nor show anything, and the app must
    /// still be busy with the second one.
    private func expectOnlyTheLastRequestCounts(
        opens id: String, requests: [String], file: StaticString = #filePath, line: UInt = #line
    ) async throws {
        try await waitForAnswer()
        XCTAssertNil(model.player.entry, "The earlier answer must not open", file: file, line: line)
        XCTAssertTrue(model.externalPlayBusy, "The last request is still open", file: file, line: line)
        await settle()
        XCTAssertEqual(model.player.entry?.mediaID, id, file: file, line: line)
        XCTAssertNil(model.error, file: file, line: line)
        XCTAssertFalse(model.externalPlayBusy, file: file, line: line)
        try await expectRequests(requests, file: file, line: line)
    }

    /// Waits for the first answer to a play request, and a moment longer for the app to take it.
    private func waitForAnswer() async throws {
        try await waitForWorker("playAnswerCount", 1)
        try await Task.sleep(for: .milliseconds(100))
    }

    private func waitForWorker(_ counter: String, _ count: Int) async throws {
        for _ in 0..<200 {
            let status = try await XCTUnwrap(WorkerRPCTransport.current).controlCall("status") as? [String: Any]
            if status?[counter] as? Int == count { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("The worker never had \(counter) \(count)")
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

/// A TV that takes every `/cast/load` and records it.
private final class LanTv: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "lan-tv")
    private var recorded: [[String: Any]] = []
    var loads: [[String: Any]] { queue.sync { recorded } }
    var device: LanTvCastDevice {
        LanTvCastDevice(id: "tv", name: "TV", host: "127.0.0.1", port: Int(listener.port?.rawValue ?? 0), platform: "tvos")
    }

    init() async throws {
        listener = try NWListener(using: .tcp)
        listener.newConnectionHandler = { [weak self] in self?.receive($0, Data()) }
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel() }

    private func receive(_ connection: NWConnection, _ before: Data) {
        if before.isEmpty { connection.start(queue: queue) }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, error in
            let all = before + (data ?? Data())
            guard let self, error == nil, let head = all.range(of: Data("\r\n\r\n".utf8)) else { return }
            if let load = try? JSONSerialization.jsonObject(with: Data(all[head.upperBound...])) as? [String: Any] {
                self.recorded.append(load)
            } else if String(decoding: all[..<head.lowerBound], as: UTF8.self).hasPrefix("POST") {
                return self.receive(connection, all)
            }
            let reply = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}"
            connection.send(content: Data(reply.utf8), completion: .contentProcessed { _ in connection.cancel() })
        }
    }
}
