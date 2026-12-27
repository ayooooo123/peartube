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
