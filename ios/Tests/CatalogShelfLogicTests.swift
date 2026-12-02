import Foundation
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

final class CatalogShelfLogicTests: XCTestCase {
    private func makeItem(
        imdbId: String,
        type: String = "movie",
        title: String = "Title",
        year: Int? = 2024,
        genres: [String] = []
    ) -> CatalogItem {
        CatalogItem(
            imdbId: imdbId,
            type: type,
            title: title,
            year: year,
            genres: genres
        )
    }

    func testCuratedShelfSpecCountsAndGenres() {
        XCTAssertEqual(CatalogShelfLogic.homeShelfSpecs.count, 20)
        XCTAssertEqual(CatalogShelfLogic.discoverMovieShelfSpecs.count, 16)
        XCTAssertEqual(CatalogShelfLogic.discoverSeriesShelfSpecs.count, 14)
        XCTAssertEqual(CatalogShelfLogic.discoverGenres.count, 15)

        // All shelf IDs are unique within each collection.
        XCTAssertEqual(Set(CatalogShelfLogic.homeShelfSpecs.map(\.id)).count, 20)
        XCTAssertEqual(Set(CatalogShelfLogic.discoverMovieShelfSpecs.map(\.id)).count, 16)
        XCTAssertEqual(Set(CatalogShelfLogic.discoverSeriesShelfSpecs.map(\.id)).count, 14)

        // Home shelves interleave movies and series.
        let homeMovies = CatalogShelfLogic.homeShelfSpecs.filter { $0.type == "movie" }
        let homeSeries = CatalogShelfLogic.homeShelfSpecs.filter { $0.type == "series" }
        XCTAssertFalse(homeMovies.isEmpty)
        XCTAssertFalse(homeSeries.isEmpty)
        XCTAssertEqual(CatalogShelfLogic.homeShelfSpecs[0].type, "movie")
        XCTAssertEqual(CatalogShelfLogic.homeShelfSpecs[1].type, "series")

        // Discover movie/series shelves strictly match their media types.
        XCTAssertTrue(CatalogShelfLogic.discoverMovieShelfSpecs.allSatisfy { $0.type == "movie" })
        XCTAssertTrue(CatalogShelfLogic.discoverSeriesShelfSpecs.allSatisfy { $0.type == "series" })

        // First genre chip is All with empty ID; all 14 curated genres follow.
        XCTAssertEqual(CatalogShelfLogic.discoverGenres.first?.id, "")
        XCTAssertEqual(CatalogShelfLogic.discoverGenres.first?.label, "All")
        let expectedGenres = [
            "Action", "Sci-Fi", "Thriller", "Drama", "Crime", "Mystery",
            "Comedy", "Horror", "Fantasy", "Adventure", "Biography",
            "History", "Animation", "Documentary"
        ]
        XCTAssertEqual(Array(CatalogShelfLogic.discoverGenres.dropFirst().map(\.id)), expectedGenres)
    }

    func testNormalizedKeyAndZeroCrossShelfDuplicates() {
        let a1 = makeItem(imdbId: "TT1160419", title: "Dune")
        let a2 = makeItem(imdbId: " imdb:tt1160419 ", title: "Dune Duplicate")
        let b = makeItem(imdbId: "tt15239678", title: "Dune: Part Two")
        let c = makeItem(imdbId: "tt0816692", title: "Interstellar")
        let noImdb1 = makeItem(imdbId: "", type: "movie", title: "Indie Film", year: 2021)
        let noImdb2 = makeItem(imdbId: "", type: "movie", title: "  indie film ", year: 2021)

        XCTAssertEqual(CatalogShelfLogic.normalizedKey(a1), "tt1160419")
        XCTAssertEqual(CatalogShelfLogic.normalizedKey(a2), "tt1160419")
        XCTAssertEqual(CatalogShelfLogic.normalizedKey(noImdb1), "movie:indie film:2021")
        XCTAssertEqual(CatalogShelfLogic.normalizedKey(noImdb2), "movie:indie film:2021")

        let shelf1 = CatalogShelf(id: "s1", title: "Trending", type: "movie", list: "top", genre: "", items: [a1, b, noImdb1])
        let shelf2 = CatalogShelf(id: "s2", title: "Sci-Fi", type: "movie", list: "top", genre: "Sci-Fi", items: [a2, c, noImdb2])

        let deduped = CatalogShelfLogic.deduplicateShelves([shelf1, shelf2])
        XCTAssertEqual(deduped[0].items.map(\.imdbId), ["TT1160419", "tt15239678", ""])
        XCTAssertEqual(deduped[1].items.map(\.imdbId), ["tt0816692"])

        // Global uniqueness across all shelves.
        let allKeys = deduped.flatMap { $0.items.map(CatalogShelfLogic.normalizedKey) }
        XCTAssertEqual(allKeys.count, Set(allKeys).count)

        // Excluded IDs are stripped across all shelves.
        let filtered = CatalogShelfLogic.deduplicateShelves([shelf1, shelf2], excludedIds: ["imdb:tt15239678", "TT0816692"])
        XCTAssertEqual(filtered[0].items.map(CatalogShelfLogic.normalizedKey), ["tt1160419", "movie:indie film:2021"])
        XCTAssertTrue(filtered[1].items.isEmpty)
    }

    func testPaginationMergeExcludesSiblingShelves() {
        let existing = [
            makeItem(imdbId: "tt0000001", title: "Existing One"),
            makeItem(imdbId: "tt0000002", title: "Existing Two")
        ]
        let siblingExcluded: Set<String> = ["tt0000003", "imdb:tt0000004"]
        let incoming = [
            makeItem(imdbId: "tt0000002", title: "Already In Existing"),
            makeItem(imdbId: "tt0000003", title: "On Sibling Shelf"),
            makeItem(imdbId: "TT0000004", title: "Also On Sibling Shelf"),
            makeItem(imdbId: "tt0000005", title: "Brand New A"),
            makeItem(imdbId: "tt0000005", title: "Brand New A Duplicate"),
            makeItem(imdbId: "tt0000006", title: "Brand New B")
        ]

        let merged = CatalogShelfLogic.mergePageItems(
            existing: existing,
            incoming: incoming,
            globalExcludedIds: siblingExcluded
        )
        XCTAssertEqual(
            merged.map(CatalogShelfLogic.normalizedKey),
            ["tt0000001", "tt0000002", "tt0000005", "tt0000006"]
        )
    }

    func testRecentWatchUpsertEpisodeSwitchResumeAndJsonRoundTrip() {
        let s1e1 = RecentWatchItem(
            id: "imdb:tt0903747",
            kind: "catalog",
            title: "Breaking Bad",
            subtitle: "S01E01",
            imdbId: "tt0903747",
            mediaType: "series",
            genres: ["Crime", "Drama"],
            entryKey: "ext:tok1",
            backdropUrl: "https://example.com/bb-bg.jpg",
            thumbnailUrl: "https://example.com/bb-poster.jpg",
            year: 2008,
            season: 1,
            episode: 1,
            positionMs: 1_200_000,
            durationMs: 2_800_000,
            watchedAtMs: 1000
        )

        var list = RecentWatchLogic.upsert(existing: [], incoming: s1e1)
        XCTAssertEqual(list.count, 1)
        XCTAssertTrue(RecentWatchLogic.isResumable(positionMs: 1_200_000, durationMs: 2_800_000))
        XCTAssertFalse(RecentWatchLogic.isResumable(positionMs: 3_000, durationMs: 2_800_000))
        XCTAssertFalse(RecentWatchLogic.isResumable(positionMs: 2_780_000, durationMs: 2_800_000))
        XCTAssertEqual(
            RecentWatchLogic.resumePositionMs(items: list, imdbId: "tt0903747", season: 1, episode: 1),
            1_200_000
        )
        XCTAssertEqual(
            RecentWatchLogic.resumePositionMs(items: list, imdbId: "tt0903747", season: 1, episode: 2),
            0
        )

        // Switching to S01E02 resets progress to 0 while preserving genres & artwork.
        let s1e2 = RecentWatchItem(
            id: "imdb:tt0903747",
            kind: "catalog",
            title: "Breaking Bad",
            subtitle: "S01E02",
            imdbId: "tt0903747",
            mediaType: "series",
            genres: [],
            entryKey: "ext:tok2",
            season: 1,
            episode: 2,
            positionMs: 0,
            durationMs: 0,
            watchedAtMs: 2000
        )
        list = RecentWatchLogic.upsert(existing: list, incoming: s1e2)
        XCTAssertEqual(list.count, 1)
        XCTAssertEqual(list[0].season, 1)
        XCTAssertEqual(list[0].episode, 2)
        XCTAssertEqual(list[0].positionMs, 0)
        XCTAssertEqual(list[0].durationMs, 0)
        XCTAssertEqual(list[0].genres, ["Crime", "Drama"])
        XCTAssertEqual(list[0].backdropUrl, "https://example.com/bb-bg.jpg")

        // JSON round-trip preserves all fields.
        let encoded = RecentWatchLogic.encodeJSON(list)
        XCTAssertNotNil(encoded)
        let decoded = RecentWatchLogic.decodeJSON(encoded)
        XCTAssertEqual(decoded, list)

        // Remove clears target item.
        let afterRemove = RecentWatchLogic.remove(existing: decoded, id: "imdb:tt0903747")
        XCTAssertTrue(afterRemove.isEmpty)

        // Cap enforces maxItems = 200.
        var many: [RecentWatchItem] = []
        for i in 1...215 {
            let item = RecentWatchItem(
                id: "imdb:tt\(String(format: "%07d", i))",
                title: "Movie \(i)",
                imdbId: "tt\(String(format: "%07d", i))",
                watchedAtMs: Int64(i)
            )
            many = RecentWatchLogic.upsert(existing: many, incoming: item)
        }
        XCTAssertEqual(many.count, RecentWatchLogic.maxItems)
        XCTAssertEqual(many.first?.title, "Movie 215")
    }

    func testBecauseYouWatchedAnchorSelectionAndWatchedExclusion() {
        let externalVideo = RecentWatchItem(
            id: "disc:youtube:abc",
            kind: "external_video",
            title: "Random Clip",
            imdbId: "",
            mediaType: "video",
            genres: ["Documentary"],
            externalUrl: "https://youtube.com/watch?v=abc"
        )
        let noGenreMovie = RecentWatchItem(
            id: "imdb:tt9999999",
            kind: "catalog",
            title: "Unknown Genres",
            imdbId: "tt9999999",
            mediaType: "movie",
            genres: []
        )
        let arrival = RecentWatchItem(
            id: "imdb:tt2543164",
            kind: "catalog",
            title: "Arrival",
            imdbId: "tt2543164",
            mediaType: "movie",
            genres: ["Sci-Fi", "Drama"]
        )
        let dune = RecentWatchItem(
            id: "imdb:tt1160419",
            kind: "catalog",
            title: "Dune",
            imdbId: "tt1160419",
            mediaType: "movie",
            genres: ["Sci-Fi", "Adventure"]
        )
        let dark = RecentWatchItem(
            id: "imdb:tt5753856",
            kind: "catalog",
            title: "Dark S01E03",
            imdbId: "tt5753856",
            mediaType: "series",
            genres: ["Sci-Fi", "Mystery"],
            season: 1,
            episode: 3
        )
        let severance = RecentWatchItem(
            id: "imdb:tt11280740",
            kind: "catalog",
            title: "Severance",
            imdbId: "tt11280740",
            mediaType: "series",
            genres: ["Thriller", "Drama"]
        )

        let recent = [externalVideo, noGenreMovie, arrival, dune, dark, severance]

        // Default maxShelves = 3: skips external video & genreless movie;
        // Arrival takes movie+Sci-Fi, Dune falls back to movie+Adventure, Dark takes series+Sci-Fi (stripping S01E03).
        let allSpecs = BecauseYouWatchedLogic.buildSpecs(recent: recent, typeFilter: nil, maxShelves: 3)
        XCTAssertEqual(allSpecs.count, 3)
        XCTAssertEqual(allSpecs[0].title, "Because you watched Arrival")
        XCTAssertEqual(allSpecs[0].type, "movie")
        XCTAssertEqual(allSpecs[0].genre, "Sci-Fi")

        XCTAssertEqual(allSpecs[1].title, "Because you watched Dune")
        XCTAssertEqual(allSpecs[1].type, "movie")
        XCTAssertEqual(allSpecs[1].genre, "Adventure")

        XCTAssertEqual(allSpecs[2].title, "Because you watched Dark")
        XCTAssertEqual(allSpecs[2].type, "series")
        XCTAssertEqual(allSpecs[2].genre, "Sci-Fi")

        // Type filter returns only series shelves.
        let seriesSpecs = BecauseYouWatchedLogic.buildSpecs(recent: recent, typeFilter: "series", maxShelves: 3)
        XCTAssertEqual(seriesSpecs.count, 2)
        XCTAssertEqual(seriesSpecs.map(\.title), ["Because you watched Dark", "Because you watched Severance"])

        // Watched IDs exclude all watched IMDb titles from recommendation shelves.
        let watchedIds = BecauseYouWatchedLogic.watchedImdbIds(recent: recent)
        XCTAssertEqual(watchedIds, Set(["tt9999999", "tt2543164", "tt1160419", "tt5753856", "tt11280740"]))

        let rawBywShelf = CatalogShelf(
            id: allSpecs[0].id,
            title: allSpecs[0].title,
            type: allSpecs[0].type,
            list: allSpecs[0].list,
            genre: allSpecs[0].genre,
            items: [
                makeItem(imdbId: "tt2543164", title: "Arrival"),
                makeItem(imdbId: "tt1160419", title: "Dune"),
                makeItem(imdbId: "tt0816692", title: "Interstellar")
            ]
        )
        let dedupedByw = CatalogShelfLogic.deduplicateShelves([rawBywShelf], excludedIds: watchedIds)
        XCTAssertEqual(dedupedByw[0].items.map(\.imdbId), ["tt0816692"])
    }
}
