import Network
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// Casts to a TV of the list "PearTube TVs" that is not paired. On iOS the worker has no HTTP server, so a library
/// entry has no URL.
@MainActor
final class LanTvCastTests: XCTestCase {
    private let film = "imdb:tt0111161"
    private let song = "album:nocturne"
    private let nextSong = "album:nocturne-2"
    private var model: AppModel!
    private var tv: LanTv!

    override func setUp() async throws {
        model = AppModel()
        // A simulator that has run the app before starts the engine here; its errors are not about the cast.
        try await Task.sleep(for: .milliseconds(300))
        await wait { !self.model.busy }
        model.error = nil
        model.notice = nil
        var rows: [[String: Any]] = [film, song, nextSong].map {
            ["key": "key-\($0)", "id": $0, "title": "Title \($0)", "size": 20_000_000, "streamUrl": "", "magnetUrl": link($0)]
        }
        rows[1].merge(["season": 1, "episode": 1, "seriesKey": "album:nocturne"]) { $1 }
        rows[2].merge(["season": 1, "episode": 2, "seriesKey": "album:nocturne"]) { $1 }
        model.entries = rows.compactMap { MediaEntry($0) }
        XCTAssertEqual(model.entries.count, 3)
        tv = try await LanTv()
        tv.reports(["loadState": "loaded", "status": "playing", "playing": true, "durationMs": 5_400_000], moving: true)
    }

    override func tearDown() async throws {
        tv.stop()
        tv = nil
        model = nil
    }

    func testALibraryFilmCastsToATvOnThisNetwork() async throws {
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.map { $0["entryKey"] as? String }, ["key-\(film)"])
        XCTAssertEqual(tv.loads.map { $0["watchLink"] as? String }, [link(film)])
        XCTAssertEqual(tv.loads.map { $0["streamUrl"] as? String }, [""])
        XCTAssertEqual(model.notice, "Playing on Living Room")
    }

    func testALibraryTrackCastsToATvOnThisNetwork() async throws {
        await wait { self.model.catalog.trackRow(forKey: "key-\(self.song)") != nil }
        model.chooseCastMusic(try XCTUnwrap(model.catalog.trackRow(forKey: "key-\(song)")))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.map { $0["entryKey"] as? String }, ["key-\(song)"])
        XCTAssertEqual(tv.loads.map { $0["mediaKind"] as? String }, ["music"])
        XCTAssertEqual(model.notice, "Playing on Living Room")
    }

    func testThePhoneWaitsUntilTheTvPlays() async throws {
        tv.reports(["loadState": "opening"])
        model.chooseCast(try entry(film))
        let cast = Task { await model.castToLanTv(tv.device) }
        await wait { !self.tv.loads.isEmpty }
        XCTAssertEqual(tv.loads.count, 1)
        try await Task.sleep(for: .seconds(2))
        XCTAssertNil(model.notice, "The TV still opens the film")
        XCTAssertNotNil(model.pendingCast)
        // A player that opened and does not move yet is not playing.
        tv.reports(["loadState": "loaded", "status": "playing", "playing": true])
        try await Task.sleep(for: .seconds(2))
        XCTAssertNil(model.notice)
        tv.reports(["loadState": "loaded", "status": "playing", "playing": true], moving: true)
        await cast.value
        XCTAssertEqual(model.notice, "Playing on Living Room")
    }

    func testATvWithAnOlderAppGetsNoLoadAndTheUserReadsWhatWorks() async throws {
        tv.capabilities = ["dpad", "media"]
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.count, 0)
        XCTAssertTrue(model.error?.contains("Pair the TV") == true, model.error ?? "no message")
        XCTAssertNil(model.notice)
        XCTAssertNotNil(model.pendingCast)
    }

    func testAnAppleTvIsNotSaidToPair() async throws {
        tv.capabilities = ["media"]
        tv.platform = "tvos"
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.count, 0)
        let said = try XCTUnwrap(model.error)
        XCTAssertTrue(said.contains("Living Room"), said)
        XCTAssertFalse(said.localizedCaseInsensitiveContains("pair"), said)
    }

    func testAnAppleTvWithARelayGetsTheKeyOfTheTitle() async throws {
        tv.capabilities = ["media", "entryKey"]
        tv.platform = "tvos"
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.map { $0["entryKey"] as? String }, ["key-\(film)"])
        XCTAssertEqual(tv.loads.map { $0["watchLink"] as? String }, [link(film)])
        XCTAssertEqual(model.notice, "Playing on Living Room")
    }

    func testARefusalOfTheTvIsShown() async throws {
        tv.reports(["loadState": "failed", "loadError": "The TV couldn’t open this title"])
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(
            model.error,
            "Living Room can’t play this. The TV couldn’t open this title. Pair the TV to play titles that this list can’t."
        )
        XCTAssertNil(model.notice)
        XCTAssertNotNil(model.pendingCast)
    }

    func testAPrivateTitleDoesNotLeaveThePhone() async throws {
        var secret = try entry(film)
        secret.isPrivate = true
        secret.streamURL = "http://10.0.0.5:8080/film.mkv"
        model.chooseCast(secret)
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.count, 0)
        XCTAssertTrue(model.error?.contains("private") == true, model.error ?? "no message")
    }

    func testAnAddressInsideThisPhoneDoesNotGoToATv() async throws {
        var clip = try entry(film)
        clip.magnetURL = ""
        clip.streamURL = "http://127.0.0.1:8080/clip.mkv"
        model.chooseCast(clip)
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.count, 0)
        XCTAssertNotNil(model.error)
    }

    func testADirectAddressStillReachesATvWithAnOlderApp() async throws {
        tv.capabilities = ["media"]
        tv.namesLoads = false
        var clip = try entry(film)
        clip.key = "ext:clip"
        clip.magnetURL = ""
        clip.streamURL = "http://10.0.0.5:8080/clip.mkv"
        model.chooseCast(clip)
        await model.castToLanTv(tv.device)
        XCTAssertEqual(tv.loads.map { $0["streamUrl"] as? String }, [clip.streamURL])
        XCTAssertEqual(model.notice, "Playing on Living Room")
    }

    func testAStopKeepsTheTvsPositionOnThePhone() async throws {
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(model.notice, "Playing on Living Room")
        let seen = try XCTUnwrap(model.lanTvCast.session).positionMs
        await model.controlLanTv("stop")
        XCTAssertEqual(tv.commands.map { $0["action"] as? String }, ["stop"])
        XCTAssertEqual(model.history["key-\(film)"]?.positionMs, seen)
    }

    func testATvThatNeverPlaysIsStoppedAndNamed() async throws {
        tv.reports(["loadState": "opening"])
        model.lanTvStartTimeout = 2
        model.chooseCast(try entry(film))
        await model.castToLanTv(tv.device)
        XCTAssertEqual(model.error, "Living Room did not start playing in time. Pair the TV to play titles that this list can’t.")
        XCTAssertEqual(tv.commands.map { $0["action"] as? String }, ["stop"])
        XCTAssertNotNil(model.pendingCast)
    }

    func testTheQueueGoesWithItsTrackAndTheStopFindsTheTrackThatTheTvReached() async throws {
        await wait { self.model.catalog.trackRow(forKey: "key-\(self.nextSong)") != nil }
        // An address inside this phone stays here: the TV gets the links.
        for i in model.entries.indices { model.entries[i].streamURL = "http://127.0.0.1:9/song" }
        let rows = try [song, nextSong].map { try XCTUnwrap(model.catalog.trackRow(forKey: "key-\($0)")) }
        model.music.playTrackList(rows, startIndex: 0, sourceLabel: "Nocturne", shuffleOn: false)
        model.chooseCastMusic()
        await model.castToLanTv(tv.device)
        let queue = try XCTUnwrap(tv.loads.first?["queue"] as? [[String: Any]])
        XCTAssertEqual(queue.map { $0["watchLink"] as? String }, [link(song), link(nextSong)])
        XCTAssertEqual(tv.loads.first?["queueIndex"] as? Int, 0)

        tv.reports(["loadState": "loaded", "status": "playing", "playing": true, "entry": ["key": "key-\(nextSong)", "title": "Two"]])
        await model.lanTvCast.refreshState()
        await model.controlLanTv("stop")
        XCTAssertEqual(model.music.currentTrack?.entry.key, "key-\(nextSong)")
        XCTAssertEqual(model.music.positionMs, try XCTUnwrap(model.lanTvCast.session).positionMs)
        XCTAssertFalse(model.music.isPlaying)
    }

    func testALongQueueKeepsItsTrackAndFitsInOneRequest() {
        let tracks = (0..<400).map { LanTvTitle(title: "Song \($0)", watchLink: link(song), entryKey: "\($0)") }
        let (items, index) = LanTvLoad.queue(tracks, around: 200)
        XCTAssertEqual(items[index]["entryKey"] as? String, "200")
        XCTAssertLessThanOrEqual(items.count, 100)
        XCTAssertGreaterThan(items.count - index, 50, "The next tracks come first")
    }

    func testAQueueWithNamesOfManyBytesFitsInOneRequest() async throws {
        func title(_ i: Int) -> LanTvTitle {
            let name = "🎹🌙第\(i)番" + String(repeating: "夜想曲の調べ", count: 20)
            return LanTvTitle(title: name, watchLink: link(song), album: name, entryKey: "\(i)", mediaKind: "music")
        }
        let tracks = (0..<400).map(title)
        try await model.lanTvCast.load(device: tv.device, title: tracks[200], loadId: "one", queue: tracks, queueIndex: 200)
        let queue = try XCTUnwrap(tv.loads.first?["queue"] as? [[String: Any]])
        XCTAssertGreaterThan(queue.count, 10)
        XCTAssertEqual(queue[try XCTUnwrap(tv.loads.first?["queueIndex"] as? Int)]["entryKey"] as? String, "200")
        // What the TV reads of one request, headers included (TvRemoteServer on Android TV, TvCastReceiver on Apple TV).
        XCTAssertLessThanOrEqual(tv.requestBytes, 65_536)
    }

    // MARK: Helpers

    private func link(_ id: String) -> String {
        let digit = id == film ? "a" : id == song ? "b" : "c"
        return "peartube://watch/\(String(repeating: digit, count: 64)):0:16:0:20000000?id=one&title=Title"
    }

    private func entry(_ id: String) throws -> MediaEntry {
        try XCTUnwrap(model.entries.first { $0.mediaID == id })
    }

    private func wait(until condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(10)
        while !condition() && Date() < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    }
}

/// A TV that records every load and command, and reports the player state that the test sets.
final class LanTv: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "lan-tv")
    private var recordedLoads: [[String: Any]] = []
    private var recordedCommands: [[String: Any]] = []
    private var player: [String: Any] = [:]
    private var moving = false
    private var position = 60_000
    private var largestRequest = 0
    /// The size of the largest request, headers included.
    var requestBytes: Int { queue.sync { largestRequest } }
    var capabilities = ["watchLink"]
    var platform = "androidtv"
    var namesLoads = true
    var loads: [[String: Any]] { queue.sync { recordedLoads } }
    var commands: [[String: Any]] { queue.sync { recordedCommands } }
    var device: LanTvCastDevice {
        LanTvCastDevice(id: "tv", name: "Living Room", host: "127.0.0.1", port: Int(listener.port?.rawValue ?? 0), platform: platform)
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

    func reports(_ state: [String: Any], moving: Bool = false) {
        queue.sync {
            player = state
            self.moving = moving
        }
    }

    private func receive(_ connection: NWConnection, _ before: Data) {
        if before.isEmpty { connection.start(queue: queue) }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, error in
            let all = before + (data ?? Data())
            guard let self, error == nil, let head = all.range(of: Data("\r\n\r\n".utf8)) else { return }
            let request = String(decoding: all[..<head.lowerBound], as: UTF8.self)
            self.largestRequest = max(self.largestRequest, all.count)
            if request.hasPrefix("POST") {
                guard let body = try? JSONSerialization.jsonObject(with: Data(all[head.upperBound...])) as? [String: Any] else {
                    return self.receive(connection, all)
                }
                if request.hasPrefix("POST /cast/load") { self.recordedLoads.append(body) } else { self.recordedCommands.append(body) }
            }
            self.answer(connection)
        }
    }

    private func answer(_ connection: NWConnection) {
        var state: [String: Any] = ["status": "idle"]
        if let load = recordedLoads.last {
            if moving { position += 700 }
            state.merge(player) { $1 }
            state["positionMs"] = position
            if namesLoads { state["loadId"] = load["loadId"] ?? "" } else { state["loadState"] = nil }
        }
        state["capabilities"] = capabilities
        let body = (try? JSONSerialization.data(withJSONObject: ["ok": true, "state": state])) ?? Data()
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
    }
}
