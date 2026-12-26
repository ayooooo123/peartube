import Network
import XCTest
@testable import PearTubeTV

/// A phone on the network casts titles of its library. The Apple TV has no node of its own: it plays them from the
/// relay that it is connected to.
@MainActor
final class TvLanCastTests: XCTestCase {
    private let film = String(repeating: "a", count: 64)
    private let song = String(repeating: "b", count: 64)
    private let nextSong = String(repeating: "c", count: 64)
    private var relay: FakeRelay!
    private var model: TvAppModel!

    override func setUp() async throws {
        relay = try await FakeRelay()
        model = TvAppModel()
        model.relayUrl = relay.url
    }

    override func tearDown() async throws {
        model.stopPlayback()
        model.musicPlayer.stop()
        model.castReceiver.stop()
        relay.stop()
        model = nil
        relay = nil
    }

    func testALibraryFilmPlaysFromTheRelayAtThePhonesPosition() async throws {
        relay.entries = [row("film", film)]
        try cast(["entryKey": "film", "startPositionMs": 90_000])
        await settled()

        let playing = try XCTUnwrap(model.activePlayback, "The film plays")
        XCTAssertTrue(playing.streamUrl.hasPrefix(relay.url), playing.streamUrl)
        XCTAssertTrue(playing.streamUrl.contains("film"), playing.streamUrl)
        XCTAssertEqual(playing.startPositionMs, 90_000)
        let state = model.remoteStateDictionary()
        XCTAssertTrue((state["capabilities"] as? [String])?.contains("entryKey") == true)
        XCTAssertEqual(state["loadId"] as? String, "load-1")
        XCTAssertEqual(state["loadState"] as? String, "loaded")
    }

    func testTheSameFileUnderAnotherKeyPlaysToo() async throws {
        relay.entries = [row("other", song), row("channel:x/film", film)]
        try cast(["entryKey": "film", "watchLink": link(film)])
        await settled()
        XCTAssertTrue(model.activePlayback?.streamUrl.contains("channel") == true, "The relay's copy of the file plays")
        // The phone knows the film by its own key.
        XCTAssertEqual(model.activePlayback?.entryKey, "film")
    }

    func testAPrivateTitleReadsLikeOneThatTheRelayLacks() async throws {
        relay.entries = [row("other", song)]
        try cast(["entryKey": "film", "watchLink": link(film)])
        await settled()
        let absent = model.remoteStateDictionary()
        XCTAssertEqual(absent["loadState"] as? String, "failed")
        XCTAssertTrue((absent["loadError"] as? String)?.contains("doesn’t have this title") == true)

        for flag in ["private", "locked"] {
            relay.entries = [row("film", film).merging([flag: true]) { $1 }]
            try cast(["entryKey": "film", "watchLink": link(film)])
            await settled()
            let secret = model.remoteStateDictionary()
            XCTAssertEqual(secret["loadState"] as? String, "failed", flag)
            XCTAssertEqual(secret["loadError"] as? String, absent["loadError"] as? String, flag)
        }
        XCTAssertNil(model.activePlayback)
    }

    func testARelayThatDoesNotAnswerIsNotSaidToLackTheTitle() async throws {
        relay.stop()
        try cast(["entryKey": "film", "watchLink": link(film)])
        await settled()
        let state = model.remoteStateDictionary()
        XCTAssertEqual(state["loadState"] as? String, "failed")
        XCTAssertTrue((state["loadError"] as? String)?.contains("can’t reach") == true, "\(state["loadError"] ?? "")")
    }

    func testTheTracksOfTheQueueThatTheRelayHasPlayInOrder() async throws {
        relay.entries = [row("one", song), row("three", nextSong)]
        let queue = ["one", "two", "three"].map { ["entryKey": $0, "title": "Song \($0)", "mediaKind": "music"] }
        try cast(["entryKey": "one", "title": "Song one", "mediaKind": "music", "queue": queue, "queueIndex": 0])
        await settled()
        XCTAssertEqual(model.musicPlayer.state.queue.map(\.entryKey), ["one", "three"])
        XCTAssertEqual(model.remoteStateDictionary()["hasNextTrack"] as? Bool, true)
        model.receiveCastCommand(TvCastControlRequest(action: "nextTrack", positionMs: nil, deltaMs: nil))
        let state = model.remoteStateDictionary()
        XCTAssertEqual((state["entry"] as? [String: Any])?["key"] as? String, "three")
        XCTAssertEqual(state["loadState"] as? String, "loaded")
    }

    func testAnAddressInsideThePhonesAppIsNotPlayed() throws {
        let body = try JSONSerialization.data(withJSONObject: ["streamUrl": "http://peartube.ipc/v1/blob?key=film", "title": "Film"])
        XCTAssertNil(TvCastHttpCodec.decodeLoad(body))
    }

    // MARK: Helpers

    private func link(_ blobs: String) -> String { "peartube://watch/\(blobs):0:16:0:1000?id=one&title=Title" }

    private func row(_ key: String, _ blobs: String) -> [String: Any] {
        ["key": key, "id": "clip:\(key)", "title": "Title \(key)", "size": 1000, "streamUrl": "/v1/blob?key=\(key)", "magnetUrl": link(blobs)]
    }

    private func cast(_ fields: [String: Any]) throws {
        let body = ["title": "Title", "mediaKind": "video", "loadId": "load-1"].merging(fields) { $1 }
        let load = TvCastHttpCodec.decodeLoad(try JSONSerialization.data(withJSONObject: body))
        model.receiveCastLoad(try XCTUnwrap(load, "The TV refuses a title without a stream address"))
    }

    private func settled() async {
        let deadline = Date().addingTimeInterval(10)
        while model.remoteStateDictionary()["loadState"] as? String == "opening", Date() < deadline {
            try? await Task.sleep(for: .milliseconds(50))
        }
    }
}

/// Answers `/v1/entries` with the rows that the test sets, in the shape of the relay (`{ results }`, src/http.js), and
/// everything else with 404.
private final class FakeRelay: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "fake-relay")
    private var rows: [[String: Any]] = []
    var entries: [[String: Any]] {
        get { queue.sync { rows } }
        set { queue.sync { rows = newValue } }
    }
    var url: String { "http://127.0.0.1:\(listener.port?.rawValue ?? 0)" }

    init() async throws {
        listener = try NWListener(using: .tcp)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, _, _ in
                guard let self else { return }
                let found = String(decoding: data ?? Data(), as: UTF8.self).hasPrefix("GET /v1/entries")
                let body = found ? ((try? JSONSerialization.data(withJSONObject: ["results": self.rows])) ?? Data()) : Data()
                let head = "HTTP/1.1 \(found ? "200 OK" : "404 Not Found")\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                connection.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel() }
}
