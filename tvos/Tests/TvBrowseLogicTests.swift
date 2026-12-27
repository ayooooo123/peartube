import XCTest
@testable import PearTubeTV

final class TvBrowseLogicTests: XCTestCase {
    private func video(_ key: String, _ mediaId: String, _ title: String, season: Int? = nil, episode: Int? = nil) -> TvLibraryEntry {
        TvLibraryEntry(
            key: key, mediaId: mediaId, title: title, year: "2020", season: season, episode: episode,
            streamUrl: "", sizeBytes: 0, isAudio: false
        )
    }

    private func track(_ key: String, _ album: String, artist: String, artUrl: String = "") -> TvLibraryEntry {
        TvLibraryEntry(
            key: key, mediaId: key, title: album, year: "2020", season: nil, episode: nil,
            streamUrl: "", sizeBytes: 0, isAudio: true, trackTitle: key, artist: artist, album: album, artUrl: artUrl
        )
    }

    private let minute: Int64 = 60_000

    func testHistorySplitsIntoTitlesToResumeAndTheRest() {
        let half = TvRecentWatchItem(id: "half", title: "Half", positionMs: 50 * minute, durationMs: 100 * minute)
        let done = TvRecentWatchItem(id: "done", title: "Done", positionMs: 99 * minute, durationMs: 100 * minute)
        let opened = TvRecentWatchItem(id: "opened", title: "Opened", durationMs: 100 * minute)
        let split = TvBrowseLogic.homeHistory([done, half, opened])
        XCTAssertEqual(split.resume.map(\.id), ["half"])
        XCTAssertEqual(split.recent.map(\.id), ["done", "opened"])
    }

    func testOnlyAFilmWatchedToTheEndIsMarkedWatched() {
        let items = [
            TvRecentWatchItem(id: "a", title: "A", imdbId: "TT0000001", positionMs: 99 * minute, durationMs: 100 * minute),
            TvRecentWatchItem(id: "b", title: "B", imdbId: "tt0000002", positionMs: 50 * minute, durationMs: 100 * minute),
            TvRecentWatchItem(id: "c", title: "C", imdbId: "tt0000003", positionMs: 0, durationMs: 100 * minute),
            TvRecentWatchItem(
                id: "d", title: "D", imdbId: "tt0000004", mediaType: "series", season: 1, episode: 1,
                positionMs: 99 * minute, durationMs: 100 * minute
            )
        ]
        XCTAssertEqual(TvBrowseLogic.watchedMovieIds(items), ["tt0000001"])
    }

    func testLibrarySortsFilesIntoMoviesShowsClipsAndAlbumsWithoutLosingAny() {
        let entries = [
            video("e2", "tt0000009:1:2", "Harbor S01E02", season: 1, episode: 2),
            video("film", "tt0000001", "Film"),
            video("clip", "youtube:abc", "Clip"),
            track("t1", "Album", artist: "One"),
            video("e1", "tt0000009:1:1", "Harbor S01E01", season: 1, episode: 1)
        ]
        XCTAssertEqual(TvBrowseLogic.movies(entries).map(\.key), ["film"])
        XCTAssertEqual(TvBrowseLogic.clips(entries).map(\.key), ["clip"])
        let shows = TvBrowseLogic.shows(entries)
        XCTAssertEqual(shows.map(\.title), ["Harbor"])
        XCTAssertEqual(shows.first?.entries.map(\.key), ["e1", "e2"])
        XCTAssertEqual(TvBrowseLogic.albums(entries).map(\.title), ["Album"])
        XCTAssertEqual(TvBrowseLogic.libraryCards(entries).map(\.id), ["show:tt0000009", "file:film", "file:clip"])
    }

    func testAShowWithoutACatalogueIdIsGroupedByItsTitle() {
        let shows = TvBrowseLogic.shows([
            video("a", "x", "Home Series S01E01", season: 1, episode: 1),
            video("b", "y", "home series S02E01", season: 2, episode: 1),
            video("c", "z", "Other S01E01", season: 1, episode: 1)
        ])
        XCTAssertEqual(shows.map { $0.entries.map(\.key) }, [["a", "b"], ["c"]])
        XCTAssertEqual(shows.first?.imdbId, "")
    }

    func testAnAlbumKeepsTrackOrderAndNamesAnArtistOnlyWhenAllAgree() {
        let albums = TvBrowseLogic.albums([
            track("t2", "Solo", artist: "One"),
            track("m1", "Mixed", artist: "One"),
            track("t1", "Solo", artist: "one", artUrl: "http://relay/art"),
            track("m2", "Mixed", artist: "Two"),
            track("m3", "Mixed", artist: "One")
        ])
        XCTAssertEqual(albums.map(\.title), ["Solo", "Mixed"])
        XCTAssertEqual(albums[0].entries.map(\.key), ["t2", "t1"])
        XCTAssertEqual(albums[0].artist, "One")
        XCTAssertEqual(albums[0].artUrl, "http://relay/art")
        XCTAssertEqual(albums[1].artist, "")
    }

    func testAnOpenedCollectionIsFoundAgainByItsId() {
        let entries = [track("t1", "Album", artist: "One"), video("e1", "tt0000009:1:1", "Harbor S01E01", season: 1, episode: 1)]
        XCTAssertEqual(TvBrowseLogic.collection(id: TvBrowseLogic.albums(entries)[0].id, in: entries)?.title, "Album")
        XCTAssertEqual(TvBrowseLogic.collection(id: "show:tt0000009", in: entries)?.title, "Harbor")
        XCTAssertNil(TvBrowseLogic.collection(id: "show:tt0000009", in: []))
    }

    func testAResumeCardShowsTheEpisodeTimeLeftAndProgress() {
        let card = TvPosterRowItem(
            recent: TvRecentWatchItem(
                id: "x", title: "Harbor S04E03", imdbId: "tt0000009", mediaType: "series", year: 2024, season: 4, episode: 3,
                positionMs: 15 * minute, durationMs: 60 * minute
            ),
            relayUrl: nil
        )
        XCTAssertEqual(card.title, "Harbor")
        XCTAssertEqual(card.badge, "S4 E3")
        XCTAssertEqual(card.meta, "2024  ·  45m left")
        XCTAssertEqual(card.progress, 0.25, accuracy: 0.001)
        XCTAssertNil(card.mark)
    }

    func testAFinishedCardIsWatchedAndHasNoProgressLine() {
        let card = TvPosterRowItem(
            recent: TvRecentWatchItem(id: "x", title: "Film", positionMs: 99 * minute, durationMs: 100 * minute),
            relayUrl: nil
        )
        XCTAssertEqual(card.mark, .watched)
        XCTAssertEqual(card.progress, 0)
        XCTAssertEqual(card.meta, "")
    }
}

/// Home shows its error when it is empty and not loading.
@MainActor
final class TvHomeLoadingTests: XCTestCase {
    override func tearDown() async throws {
        UnreachableNetwork.hold(nil)
    }

    private func makeModel() -> TvAppModel {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [UnreachableNetwork.self]
        let model = TvAppModel(client: TvMediaClient(configuration: config))
        model.relayUrl = "http://127.0.0.1:9"
        return model
    }

    private func waitForHeldRequest() async {
        for _ in 0..<500 where !UnreachableNetwork.isHolding { try? await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertTrue(UnreachableNetwork.isHolding, "the request never started")
    }

    func testASlowRelayCheckIsLoadingAndAnEmptyLoadEndsInTheError() async {
        UnreachableNetwork.hold("/v1/status")
        let model = makeModel()
        XCTAssertTrue(model.homeLoading, "the first frame, before anything was asked")

        let load = Task { await model.bootstrap() }
        await waitForHeldRequest()
        XCTAssertTrue(model.homeLoading, "the relay has not answered")

        UnreachableNetwork.hold(nil)
        await load.value
        XCTAssertTrue(model.homeShelves.isEmpty)
        XCTAssertFalse(model.homeLoading, "nothing came")
    }

    func testTryAgainIsLoadingAtOnce() async {
        let model = makeModel()
        await model.bootstrap()
        XCTAssertFalse(model.homeLoading)

        UnreachableNetwork.hold("/v1/status")
        let retry = Task { await model.bootstrap() }
        await waitForHeldRequest()
        XCTAssertTrue(model.homeLoading, "the relay has not answered")

        UnreachableNetwork.hold(nil)
        await retry.value
        XCTAssertFalse(model.homeLoading)
    }

    func testAReplacedLoadLeavesTheLoadingStateToTheNewOne() async {
        UnreachableNetwork.hold("/catalog/")
        let model = makeModel()
        let first = Task { await model.bootstrap() }
        await waitForHeldRequest()
        let second = Task { await model.bootstrap() }
        // The second load cancels the first one's requests, so the first ends while the second waits.
        await first.value
        XCTAssertTrue(model.homeLoading, "the second load still runs")

        UnreachableNetwork.hold(nil)
        await second.value
        XCTAssertFalse(model.homeLoading)
    }

    func testACancelledLoadEndsTheLoadingState() async {
        UnreachableNetwork.hold("/v1/status")
        let model = makeModel()
        let load = Task { await model.bootstrap() }
        await waitForHeldRequest()
        load.cancel()
        await load.value
        XCTAssertFalse(model.homeLoading)
    }
}

/// Every request fails, and one kind can be held back first. Nothing leaves this machine.
private final class UnreachableNetwork: URLProtocol {
    private static let lock = NSLock()
    private static var heldPath: String?
    private static var held: [UnreachableNetwork] = []

    static var isHolding: Bool { lock.withLock { !held.isEmpty } }

    /// Holds requests with this text in their path. Those held for another text fail now.
    static func hold(_ path: String?) {
        let released = lock.withLock {
            defer { held = [] }
            heldPath = path
            return held
        }
        released.forEach { $0.fail() }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let holds = Self.lock.withLock {
            guard let path = Self.heldPath, request.url?.path.contains(path) == true else { return false }
            Self.held.append(self)
            return true
        }
        if !holds { fail() }
    }

    override func stopLoading() {
        Self.lock.withLock { Self.held.removeAll { $0 === self } }
    }

    private func fail() {
        client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
    }
}
