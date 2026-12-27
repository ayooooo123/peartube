import XCTest
@testable import PearTubeTV

final class TvMusicPlayerTests: XCTestCase {
    func testMusicCastDetectionAndVideoRejection() {
        XCTAssertTrue(
            TvMusicCastLogic.isMusicCast(
                mediaKind: "music",
                entryId: "",
                entryKey: "",
                title: "Track",
                streamUrl: "http://192.168.1.5:8174/stream"
            )
        )
        XCTAssertTrue(
            TvMusicCastLogic.isMusicCast(
                entryId: "music:yt:abc123",
                title: "Midnight City — M83",
                streamUrl: "http://192.168.1.5:8174/r/token"
            )
        )
        XCTAssertTrue(
            TvMusicCastLogic.isMusicCast(
                title: "03 - Song.flac",
                streamUrl: "http://192.168.1.5:8174/file.flac"
            )
        )
        XCTAssertFalse(
            TvMusicCastLogic.isMusicCast(
                entryId: "imdb:tt0133093",
                title: "The Matrix (1999)",
                streamUrl: "http://192.168.1.5:8174/movie.mkv"
            )
        )
        XCTAssertFalse(
            TvMusicCastLogic.isMusicCast(
                mediaKind: "video",
                title: "Concert.mp3",
                streamUrl: "http://192.168.1.5:8174/concert.mp3"
            )
        )
    }

    func testParseMetadataSplitsTitleAndArtist() {
        let split = TvMusicCastLogic.parseMetadata(title: "Teardrop — Massive Attack")
        XCTAssertEqual(split.title, "Teardrop")
        XCTAssertEqual(split.artist, "Massive Attack")
        XCTAssertEqual(split.album, "Cast from Phone")
        XCTAssertEqual(split.monogram, "TE")

        let explicit = TvMusicCastLogic.parseMetadata(
            title: "Teardrop — Massive Attack",
            artist: "Massive Attack",
            album: "Mezzanine"
        )
        XCTAssertEqual(explicit.title, "Teardrop")
        XCTAssertEqual(explicit.artist, "Massive Attack")
        XCTAssertEqual(explicit.album, "Mezzanine")
    }

    func testHttpCodecDecodesLoadAndControlRequests() {
        let loadBody = """
        {"streamUrl":"http://192.168.1.9:9999/r/abc","title":"Intro — The xx","artist":"The xx","album":"xx","mediaKind":"music","startPositionMs":15000}
        """
        let raw = "POST /cast/load HTTP/1.1\r\nHost: appletv.local\r\nContent-Length: \(loadBody.utf8.count)\r\n\r\n\(loadBody)"
        let parsed = TvCastHttpCodec.parseRequest(Data(raw.utf8))
        XCTAssertEqual(parsed?.method, "POST")
        XCTAssertEqual(parsed?.path, "/cast/load")

        let load = parsed.flatMap { TvCastHttpCodec.decodeLoad($0.body) }
        XCTAssertEqual(load?.streamUrl, "http://192.168.1.9:9999/r/abc")
        XCTAssertEqual(load?.title, "Intro — The xx")
        XCTAssertEqual(load?.artist, "The xx")
        XCTAssertEqual(load?.album, "xx")
        XCTAssertEqual(load?.mediaKind, "music")
        XCTAssertEqual(load?.startPositionMs, 15_000)

        let cmdBody = #"{"action":"skip","deltaMs":15000}"#
        let cmd = TvCastHttpCodec.decodeCommand(Data(cmdBody.utf8))
        XCTAssertEqual(cmd?.action, "skip")
        XCTAssertEqual(cmd?.deltaMs, 15_000)

        let navBody = #"{"action":"search","query":"dune","value":"search","stream":1,"volume":0.5,"muted":false}"#
        let navCmd = TvCastHttpCodec.decodeCommand(Data(navBody.utf8))
        XCTAssertEqual(navCmd?.action, "search")
        XCTAssertEqual(navCmd?.query, "dune")
        XCTAssertEqual(navCmd?.value, "search")
        XCTAssertEqual(navCmd?.stream, 1)
        XCTAssertEqual(navCmd?.volume, 0.5)
        XCTAssertEqual(navCmd?.muted, false)
    }

    @MainActor
    func testRemoteTabResolutionAndNavigation() {
        XCTAssertEqual(TvAppModel.resolveRemoteTab("home"), .home)
        XCTAssertEqual(TvAppModel.resolveRemoteTab("watch"), .watch)
        XCTAssertEqual(TvAppModel.resolveRemoteTab("listen"), .listen)
        // Older phones send the tab names from before Watch and Listen.
        XCTAssertEqual(TvAppModel.resolveRemoteTab("library"), .watch)
        XCTAssertEqual(TvAppModel.resolveRemoteTab("discover"), .discover)
        XCTAssertEqual(TvAppModel.resolveRemoteTab("search"), .search)
        XCTAssertEqual(TvAppModel.resolveRemoteTab("settings"), .providers)
        XCTAssertEqual(TvAppModel.resolveRemoteTab("account"), .account)
        XCTAssertNil(TvAppModel.resolveRemoteTab("unknown"))
    }

    @MainActor
    func testCastMusicStartsMinimizedAndCanExpandAndMinimize() {
        let controller = TvMusicPlayerController()
        controller.loadCastMusic(
            streamUrl: "http://127.0.0.1:8174/test-audio.m4a",
            title: "Starboy — The Weeknd",
            album: "Starboy",
            startPositionMs: 5_000
        )

        XCTAssertTrue(controller.state.isActive)
        XCTAssertTrue(controller.state.isCastActive)
        XCTAssertFalse(controller.state.expanded, "Cast music must start minimized")
        XCTAssertEqual(controller.state.currentTrack?.title, "Starboy")
        XCTAssertEqual(controller.state.currentTrack?.artist, "The Weeknd")
        XCTAssertEqual(controller.state.positionMs, 5_000)

        controller.expand()
        XCTAssertTrue(controller.state.expanded)

        controller.minimize()
        XCTAssertFalse(controller.state.expanded)
        XCTAssertTrue(controller.state.isActive)

        XCTAssertTrue(controller.handleCastCommand(action: "pause"))
        XCTAssertFalse(controller.state.playing)

        XCTAssertTrue(controller.handleCastCommand(action: "expand"))
        XCTAssertTrue(controller.state.expanded)

        XCTAssertTrue(controller.handleCastCommand(action: "stop"))
        XCTAssertFalse(controller.state.isActive)
        XCTAssertFalse(controller.state.expanded)
    }
}
