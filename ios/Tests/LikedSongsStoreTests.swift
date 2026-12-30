import SwiftUI
import XCTest
@testable import PearTube

final class LikedSongsStoreTests: XCTestCase {
    func testCanonicalSongIdStripsFeaturingCredits() {
        let a = canonicalSongId(title: "Midnight City (feat. M83)", artist: "Artist Name")
        let b = canonicalSongId(title: "Midnight City [ft. Someone]", artist: "artist name")
        let c = canonicalSongId(title: "Midnight City feat. Guest", artist: "Artist Name")
        let d = canonicalSongId(title: "Midnight City", artist: "Artist Name")
        XCTAssertEqual(a, d)
        XCTAssertEqual(b, d)
        XCTAssertEqual(c, d)
        XCTAssertEqual(a, "sig:artist name|midnight city")
    }

    func testCanonicalSongIdFallbacks() {
        XCTAssertEqual(
            canonicalSongId(title: "Solo Track", artist: "", externalVideoId: "abc123"),
            "vid:abc123"
        )
        XCTAssertEqual(
            canonicalSongId(title: "Solo Track", artist: "", entryKey: "k-42"),
            "key:k-42"
        )
        XCTAssertEqual(
            canonicalSongId(title: "Solo Track", artist: "", album: "My Album"),
            "title:solo track|my album"
        )
    }

    func testResolvePlayableTrackPrefersLocalNonYouTube() {
        let ytEntry = MediaEntry(
            key: "yt-1",
            mediaID: "yt:abc:s01e01",
            title: "Artist · Album",
            size: 4_000_000,
            local: false,
            streamURL: "http://127.0.0.1/yt",
            seasonNumber: 1,
            episodeNumber: 1,
            seriesKey: "yt:abc",
            music: MusicMeta(title: "Midnight City", artist: "M83")
        )
        let localFlac = MediaEntry(
            key: "flac-1",
            mediaID: "album:abc:s01e01",
            title: "Artist · Album",
            size: 38_000_000,
            local: true,
            streamURL: "http://127.0.0.1/flac",
            seasonNumber: 1,
            episodeNumber: 1,
            seriesKey: "album:abc",
            music: MusicMeta(title: "Midnight City", artist: "M83")
        )
        let catalog = LibraryCatalog.build(entries: [ytEntry, localFlac])
        let record = SavedSongRecord(
            id: canonicalSongId(title: "Midnight City (feat. Guest)", artist: "M83"),
            title: "Midnight City (feat. Guest)",
            artist: "M83",
            externalVideoId: "abc"
        )

        let resolved = record.resolvePlayableTrack(in: catalog)
        XCTAssertEqual(resolved?.entry.key, "flac-1")
    }

    private func song(_ key: String, _ title: String, _ artist: String) -> MediaEntry {
        MediaEntry(
            key: key, mediaID: "album:\(key):s01e01", title: "\(artist) · Album", size: 1_000, local: true,
            streamURL: "http://127.0.0.1/\(key)", seasonNumber: 1, episodeNumber: 1, seriesKey: "album:\(key)",
            music: MusicMeta(title: title, artist: artist)
        )
    }

    func testCatalogHasSong() {
        func liked(_ title: String, _ artist: String, key: String = "") -> SavedSongRecord {
            SavedSongRecord(id: "id", title: title, artist: artist, entryKey: key)
        }
        let before = LibraryCatalog.build(entries: [
            song("a", "Déjà Vu", "Beyoncé"), song("b", "DEJA VU", "beyonce"), song("c", "Intro", ""), song("d", "?!", "")
        ])
        XCTAssertTrue(before.hasSong(liked("deja vu", "BEYONCE")))
        XCTAssertTrue(before.hasSong(liked("Another name", "Someone", key: "a")))
        XCTAssertTrue(before.hasSong(liked("Déjà Vu", "Beyoncé", key: "gone")))
        XCTAssertTrue(before.hasSong(liked("intro", "")))
        XCTAssertFalse(before.hasSong(liked("Déjà Vu", "Katy Perry")))
        XCTAssertFalse(before.hasSong(liked("Déjà Vu (feat. Jay-Z)", "Beyoncé")))
        XCTAssertFalse(before.hasSong(liked("", "")))
        XCTAssertFalse(before.hasSong(liked("...", "")), "a name with no letters matches nothing")

        // A reload makes a new catalog: one song is gone and one is new.
        let after = LibraryCatalog.build(entries: [song("c", "Intro", ""), song("e", "Halo", "Beyoncé")])
        XCTAssertFalse(after.hasSong(liked("deja vu", "BEYONCE", key: "a")))
        XCTAssertTrue(after.hasSong(liked("halo", "beyonce")))
        XCTAssertFalse(LibraryCatalog.empty.hasSong(liked("halo", "beyonce", key: "e")))
    }

    func testCatalogReadsTheLibraryOnceForAllLikedSongs() {
        let catalog = LibraryCatalog.build(entries: (0..<1_000).map { song("k\($0)", "Song \($0)", "Artist \($0)") })
        let streamed = SavedSongRecord(id: "id", title: "Not here", artist: "Nobody", entryKey: "disc:1")
        let clock = ContinuousClock()
        let first = clock.measure { XCTAssertFalse(catalog.hasSong(streamed)) }
        let next200 = clock.measure { for _ in 0..<200 { _ = catalog.hasSong(streamed) } }
        // One read of the library costs `first`. Reading it again for each song would cost about 200 times that.
        XCTAssertLessThan(next200, first * 20)
    }

    func testCatalogSortsVideosOnce() {
        func video(_ id: String, _ title: String) -> MediaEntry {
            MediaEntry(key: id, mediaID: id, title: title, size: 1, local: true, streamURL: "http://127.0.0.1/v")
        }
        let catalog = LibraryCatalog.build(entries: [
            video("imdb:tt0000010", "Film 10"), video("imdb:tt0000002", "film 2"), video("clip", "Éclair"), video("imdb:tt0000003:s01e01", "Alpha")
        ])
        XCTAssertEqual(catalog.moviesAndSeries.map(\.title), ["Alpha", "film 2", "Film 10"])
        XCTAssertEqual(catalog.allVideos.map(\.title), ["Alpha", "Éclair", "film 2", "Film 10"])

        // Both arrays are alive, so the same address means the same array and not a second sort.
        func sameStorage(_ a: [LibraryTile], _ b: [LibraryTile]) -> Bool {
            a.withUnsafeBufferPointer { x in b.withUnsafeBufferPointer { y in x.baseAddress == y.baseAddress } }
        }
        XCTAssertTrue(sameStorage(catalog.moviesAndSeries, catalog.moviesAndSeries))
        XCTAssertTrue(sameStorage(catalog.allVideos, catalog.allVideos))
    }

    @MainActor
    func testHomeWorksOutContinueWatchingOncePerDraw() throws {
        let model = AppModel()
        // Few shows with many episodes: only the continue list reads every episode, so it is most of a draw.
        model.entries = (0..<60_000).map {
            let id = String(format: "imdb:tt%07d:s01e%03d", $0 / 300, $0 % 300 + 1)
            return MediaEntry(key: "e\($0)", mediaID: id, title: "Show \($0 / 300)", size: 1, local: true)
        }
        model.history = [
            "e1": WatchProgress(positionMs: 600_000, durationMs: 6_000_000, updatedAt: 1),
            "e900": WatchProgress(positionMs: 600_000, durationMs: 6_000_000, updatedAt: 2)
        ]
        _ = (model.catalog.allVideos, model.catalog.moviesAndSeries)
        XCTAssertEqual(model.continueVideos.map(\.entry.key), ["e900", "e1"])

        let clock = ContinuousClock()
        func best(_ work: () -> Void) -> Duration { (0..<3).map { _ in clock.measure(work) }.min()! }
        let once = best { _ = model.continueVideos }
        // SwiftUI draws only in a window on a scene. The tests run inside the app, so there is one.
        let window = UIWindow(windowScene: try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene))
        defer { window.isHidden = true }
        window.isHidden = false
        let draw = best {
            window.rootViewController = UIHostingController(
                rootView: HomeScreen(model: model, music: model.music, onNavigate: { _ in })
            )
            window.layoutIfNeeded()
        }
        print("Home draw / one continue list: \(draw / once)")
        XCTAssertGreaterThan(draw, once * 0.8, "Home did not draw")
        // Home shows the list in several places. A draw that works it out for each of them costs five times `once`.
        XCTAssertLessThan(draw, once * 3)
    }

    func testSongCollectionReducerToggleRestoreAndRecent() {
        let song = SavedSongRecord(id: "sig:a|b", title: "B", artist: "A", timestampMs: 100)
        let (afterAdd, liked) = SongCollectionReducer.toggleLiked(current: [], record: song, nowMs: 200)
        XCTAssertTrue(liked)
        XCTAssertEqual(afterAdd.count, 1)

        let (afterRemove, stillLiked) = SongCollectionReducer.toggleLiked(current: afterAdd, record: song, nowMs: 300)
        XCTAssertFalse(stillLiked)
        XCTAssertTrue(afterRemove.isEmpty)

        let restored = SongCollectionReducer.restoreLiked(current: afterRemove, record: song)
        XCTAssertEqual(restored.map(\.id), ["sig:a|b"])

        let rec1 = SongCollectionReducer.recordRecent(current: [], record: song, nowMs: 400)
        let rec2 = SongCollectionReducer.recordRecent(current: rec1, record: song, nowMs: 500)
        XCTAssertEqual(rec2.count, 1)
        XCTAssertEqual(rec2.first?.playCount, 2)
        XCTAssertEqual(rec2.first?.timestampMs, 500)
    }

    func testSongCollectionStoreAtomicRoundTrip() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("peartube-liked-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = SongCollectionStore(directory: tmp, filename: "liked-songs.json")
        let item = SavedSongRecord(id: "sig:radiohead|reckoner", title: "Reckoner", artist: "Radiohead", album: "In Rainbows", timestampMs: 1234)
        store.save([item])

        let loaded = store.load()
        XCTAssertEqual(loaded.count, 1)
        XCTAssertEqual(loaded.first?.id, item.id)
        XCTAssertEqual(loaded.first?.title, "Reckoner")
        XCTAssertEqual(loaded.first?.album, "In Rainbows")
    }

    func testSearchRankingDidYouMeanSuppressesExactMatch() {
        let candidates = ["Interstellar", "Interstate", "Inception"]
        XCTAssertNil(SearchRanking.didYouMean(query: "interstellar", candidates: candidates))
        XCTAssertNil(SearchRanking.didYouMean(query: "INTERSTELLAR!", candidates: candidates))
        XCTAssertEqual(SearchRanking.didYouMean(query: "Interstelar", candidates: candidates), "Interstellar")
    }
}
