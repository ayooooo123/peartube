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
