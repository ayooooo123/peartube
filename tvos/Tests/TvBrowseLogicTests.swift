import Combine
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
    private let oldRelay = "http://127.0.0.1:9"
    private let newRelay = "http://127.0.0.1:10"
    private var watching: Set<AnyCancellable> = []

    override func setUp() async throws {
        FakeNetwork.reset()
    }

    override func tearDown() async throws {
        watching = []
        FakeNetwork.reset()
    }

    private func makeModel() -> TvAppModel {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeNetwork.self]
        let model = TvAppModel(client: TvMediaClient(configuration: config))
        model.relayUrl = oldRelay
        return model
    }

    /// A relay that is on, with one film in its library and in every shelf.
    private func turnOn(_ relay: String) {
        FakeNetwork.answer("\(relay)/v1/status", #"{"version":"1"}"#)
        FakeNetwork.answer("\(relay)/v1/entries", #"[{"key":"k1","title":"New Film"}]"#)
        FakeNetwork.answer("\(relay)/v1/catalog/browse", #"{"items":[{"imdb_id":"tt9900001","title":"New Film"}]}"#)
    }

    private func wait(_ what: String, until done: () -> Bool) async {
        for _ in 0..<500 where !done() { try? await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertTrue(done(), "never happened: \(what)")
    }

    private func waitForHeldRequest() async {
        await wait("a request is held") { FakeNetwork.isHolding }
    }

    // A cancelled request ends at once, so the end state alone can hide a wrong write that a later one covers.
    // These tests record every write.

    func testAnOldRelayCheckWritesNothingAfterANewOneStarted() async {
        turnOn(newRelay)
        FakeNetwork.hold("\(oldRelay)/v1/status")
        let model = makeModel()
        let old = Task { await model.refreshRelayAndLibrary() }
        await waitForHeldRequest()
        var connected: [Bool] = []
        model.$relayStatus.dropFirst().sink { connected.append($0.connected) }.store(in: &watching)

        model.relayUrl = newRelay
        await model.refreshRelayAndLibrary()
        FakeNetwork.hold(nil)
        await old.value

        XCTAssertEqual(connected, [true])
        XCTAssertEqual(model.detectedLocalRelayUrl, newRelay)
        XCTAssertEqual(model.libraryEntries.map(\.title), ["New Film"])
    }

    func testAnOldLibraryAnswerDoesNotReplaceTheNewLibrary() async {
        turnOn(oldRelay)
        turnOn(newRelay)
        FakeNetwork.answer("\(oldRelay)/v1/entries", #"[{"key":"k0","title":"Old Film"}]"#)
        FakeNetwork.hold("\(oldRelay)/v1/entries")
        let model = makeModel()
        let old = Task { await model.refreshRelayAndLibrary() }
        await waitForHeldRequest()
        var libraries: [[String]] = []
        model.$libraryEntries.dropFirst().sink { libraries.append($0.map(\.title)) }.store(in: &watching)

        model.relayUrl = newRelay
        await model.refreshRelayAndLibrary()
        FakeNetwork.hold(nil)
        await old.value

        XCTAssertEqual(libraries, [["New Film"]])
        XCTAssertEqual(model.detectedLocalRelayUrl, newRelay)
        XCTAssertTrue(model.relayStatus.connected)
    }

    func testALoadWhoseCheckWasReplacedTakesItsShelvesFromTheNewestCheck() async {
        // With no saved address, only the check finds a relay: on the simulator it always tries this one.
        let found = "http://127.0.0.1:8174"
        turnOn(found)
        FakeNetwork.hold("\(found)/v1/status")
        let model = makeModel()
        model.relayUrl = ""
        let load = Task { await model.bootstrap() }
        await waitForHeldRequest()

        let refresh = Task { await model.refreshRelayAndLibrary() }
        await wait("the second check asks the relay") { FakeNetwork.count("\(found)/v1/status") == 2 }
        FakeNetwork.hold(nil)
        await refresh.value
        await load.value

        XCTAssertEqual(model.homeShelves.first?.items.map(\.title), ["New Film"])
        XCTAssertFalse(model.homeLoading)
    }

    func testAReplacedShelfBatchWritesNothing() async {
        turnOn(newRelay)
        FakeNetwork.hold("\(oldRelay)/v1/catalog/")
        let model = makeModel()
        let old = Task { await model.bootstrap() }
        await waitForHeldRequest()
        var shelfCounts: [Int] = []
        model.$homeShelves.dropFirst().sink { shelfCounts.append($0.count) }.store(in: &watching)

        model.relayUrl = newRelay
        await model.bootstrap()
        FakeNetwork.hold(nil)
        await old.value

        XCTAssertFalse(shelfCounts.isEmpty, "the new load shows its shelves")
        XCTAssertFalse(shelfCounts.contains(0), "the replaced batch came back empty")
    }

    func testAReplacedSaveSaysNothing() async {
        let key = "peartube.tv.relayUrl"
        let saved = UserDefaults.standard.string(forKey: key)
        defer { UserDefaults.standard.set(saved, forKey: key) }
        turnOn(newRelay)
        FakeNetwork.hold("\(oldRelay)/v1/status")
        let model = makeModel()
        var notices: [String] = []
        model.$notice.compactMap { $0 }.sink { notices.append($0) }.store(in: &watching)

        model.saveRelayUrl(oldRelay)
        await waitForHeldRequest()
        model.saveRelayUrl(newRelay)
        await wait("the new load ends") { !model.homeLoading && !notices.isEmpty }

        XCTAssertEqual(notices, ["Connected to PearTube Relay"])
    }

    func testASlowRelayCheckIsLoadingAndAnEmptyLoadEndsInTheError() async {
        FakeNetwork.hold("/v1/status")
        let model = makeModel()
        XCTAssertTrue(model.homeLoading, "the first frame, before anything was asked")

        let load = Task { await model.bootstrap() }
        await waitForHeldRequest()
        XCTAssertTrue(model.homeLoading, "the relay has not answered")

        FakeNetwork.hold(nil)
        await load.value
        XCTAssertTrue(model.homeShelves.isEmpty)
        XCTAssertFalse(model.homeLoading, "nothing came")
    }

    func testTryAgainIsLoadingAtOnce() async {
        let model = makeModel()
        await model.bootstrap()
        XCTAssertFalse(model.homeLoading)

        FakeNetwork.hold("/v1/status")
        let retry = Task { await model.bootstrap() }
        await waitForHeldRequest()
        XCTAssertTrue(model.homeLoading, "the relay has not answered")

        FakeNetwork.hold(nil)
        await retry.value
        XCTAssertFalse(model.homeLoading)
    }

    func testAReplacedLoadLeavesTheLoadingStateToTheNewOne() async {
        FakeNetwork.hold("/catalog/")
        let model = makeModel()
        let first = Task { await model.bootstrap() }
        await waitForHeldRequest()
        let second = Task { await model.bootstrap() }
        // The second load cancels the first one's requests, so the first ends while the second waits.
        await first.value
        XCTAssertTrue(model.homeLoading, "the second load still runs")

        FakeNetwork.hold(nil)
        await second.value
        XCTAssertFalse(model.homeLoading)
    }

    /// A guard for later changes, not proof of a fix: the code before the fix passes it too.
    func testACancelledLoadEndsTheLoadingState() async {
        FakeNetwork.hold("/v1/status")
        let model = makeModel()
        let load = Task { await model.bootstrap() }
        await waitForHeldRequest()
        load.cancel()
        FakeNetwork.hold(nil)
        await load.value
        XCTAssertFalse(model.homeLoading)
    }
}

/// A request fails unless it has a fixed answer, and one kind can be held back first. Nothing leaves this machine.
private final class FakeNetwork: URLProtocol {
    private static let lock = NSLock()
    private static var answers: [String: String] = [:]
    private static var asked: [String] = []
    private static var heldText: String?
    private static var held: [FakeNetwork] = []

    static var isHolding: Bool { lock.withLock { !held.isEmpty } }

    /// How many requests started with this address.
    static func count(_ address: String) -> Int {
        lock.withLock { asked.filter { $0.hasPrefix(address) }.count }
    }

    /// Answers requests that start with this address with this JSON.
    static func answer(_ address: String, _ json: String) {
        lock.withLock { answers[address] = json }
    }

    /// Holds requests with this text in their address. Those held for another text end now.
    static func hold(_ text: String?) {
        let released = lock.withLock {
            defer { held = [] }
            heldText = text
            return held
        }
        released.forEach { $0.finish() }
    }

    static func reset() {
        lock.withLock {
            answers = [:]
            asked = []
        }
        hold(nil)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let address = request.url?.absoluteString ?? ""
        let holds = Self.lock.withLock {
            Self.asked.append(address)
            guard let text = Self.heldText, address.contains(text) else { return false }
            Self.held.append(self)
            return true
        }
        if !holds { finish() }
    }

    override func stopLoading() {
        Self.lock.withLock { Self.held.removeAll { $0 === self } }
    }

    private func finish() {
        guard let url = request.url,
              let json = Self.lock.withLock({ Self.answers.first { url.absoluteString.hasPrefix($0.key) }?.value }),
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
