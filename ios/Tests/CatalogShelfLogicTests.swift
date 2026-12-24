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
        XCTAssertEqual(allSpecs[0].seedImdb, "tt2543164")

        XCTAssertEqual(allSpecs[1].title, "Because you watched Dune")
        XCTAssertEqual(allSpecs[1].type, "movie")
        XCTAssertEqual(allSpecs[1].genre, "Adventure")
        XCTAssertEqual(allSpecs[1].seedImdb, "tt1160419")

        XCTAssertEqual(allSpecs[2].title, "Because you watched Dark")
        XCTAssertEqual(allSpecs[2].type, "series")
        XCTAssertEqual(allSpecs[2].genre, "Sci-Fi")
        XCTAssertEqual(allSpecs[2].seedImdb, "tt5753856")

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

    func testSessionShuffleDeterminismSeedVarianceAndPaginationStability() {
        let empty: [CatalogItem] = []
        XCTAssertEqual(CatalogShelfLogic.shuffleForSession(empty, sessionSeed: 42, scopeKey: "s:p0"), [])

        let single = [makeItem(imdbId: "tt0000001", title: "Only One")]
        XCTAssertEqual(CatalogShelfLogic.shuffleForSession(single, sessionSeed: 42, scopeKey: "s:p0"), single)

        let items = (1...20).map { i in
            makeItem(imdbId: String(format: "tt%07d", i), title: "Movie \(i)")
        }

        let run1 = CatalogShelfLogic.shuffleForSession(items, sessionSeed: 0x1234_5678_9abc_def0, scopeKey: "home_trending_movies:p0")
        let run2 = CatalogShelfLogic.shuffleForSession(items, sessionSeed: 0x1234_5678_9abc_def0, scopeKey: "home_trending_movies:p0")
        XCTAssertEqual(run1, run2)
        XCTAssertEqual(Set(run1.map(\.imdbId)), Set(items.map(\.imdbId)))
        XCTAssertNotEqual(run1.map(\.imdbId), items.map(\.imdbId))

        let otherSeed = CatalogShelfLogic.shuffleForSession(items, sessionSeed: 0xfedc_ba98_7654_3210, scopeKey: "home_trending_movies:p0")
        XCTAssertNotEqual(run1.map(\.imdbId), otherSeed.map(\.imdbId))

        let otherScope = CatalogShelfLogic.shuffleForSession(items, sessionSeed: 0x1234_5678_9abc_def0, scopeKey: "home_action_movies:p0")
        XCTAssertNotEqual(run1.map(\.imdbId), otherScope.map(\.imdbId))

        // Pagination stability: shuffling only incoming page 2 preserves existing page 1 prefix intact.
        let page1 = Array(run1.prefix(10))
        let rawPage2 = (11...25).map { i in
            makeItem(imdbId: String(format: "tt%07d", i), title: "Movie \(i)")
        }
        let shuffledPage2 = CatalogShelfLogic.shuffleForSession(rawPage2, sessionSeed: 0x1234_5678_9abc_def0, scopeKey: "home_trending_movies:skip:20")
        let merged = CatalogShelfLogic.mergePageItems(existing: page1, incoming: shuffledPage2)
        XCTAssertEqual(Array(merged.prefix(page1.count)), page1)
        XCTAssertEqual(merged.count, Set(merged.map(CatalogShelfLogic.normalizedKey)).count)
    }

    func testSimilarListsArePinnedOnlyAfterAFinalEngineAnswer() throws {
        XCTAssertFalse(SimilarTitlesLogic.canPinSimilar(hasImdb: true, engineProvisional: true))
        XCTAssertFalse(SimilarTitlesLogic.canPinSimilar(hasImdb: true, engineProvisional: nil))
        XCTAssertTrue(SimilarTitlesLogic.canPinSimilar(hasImdb: true, engineProvisional: false))
        XCTAssertTrue(SimilarTitlesLogic.canPinSimilar(hasImdb: false, engineProvisional: nil))
        let json = #"{"items":[],"source":"cinemeta","provisional":true}"#
        let parsed = try JSONDecoder().decode(CatalogBrowseResult.self, from: Data(json.utf8))
        XCTAssertTrue(parsed.provisional)
    }

    func testSimilarTitlesQuerySpecsCanonicalGenresAndRanking() {
        XCTAssertEqual(SimilarTitlesLogic.canonicalGenre(for: "Science Fiction"), "Sci-Fi")
        XCTAssertEqual(SimilarTitlesLogic.canonicalGenre(for: "Romance"), "Romance")
        XCTAssertEqual(SimilarTitlesLogic.canonicalGenre(for: "Western"), "Western")
        XCTAssertEqual(SimilarTitlesLogic.canonicalGenre(for: "Music"), "Music")
        XCTAssertNil(SimilarTitlesLogic.canonicalGenre(for: "   "))

        let twoGenreSpecs = SimilarTitlesLogic.buildQuerySpecs(
            mediaType: "series",
            genres: ["Sci-Fi", "Science Fiction", "Mystery", "Drama"]
        )
        XCTAssertEqual(twoGenreSpecs, [
            SimilarTitlesLogic.SimilarQuerySpec(type: "series", list: "top", genre: "Sci-Fi"),
            SimilarTitlesLogic.SimilarQuerySpec(type: "series", list: "imdbRating", genre: "Sci-Fi"),
            SimilarTitlesLogic.SimilarQuerySpec(type: "series", list: "top", genre: "Mystery")
        ])

        let oneGenreSpecs = SimilarTitlesLogic.buildQuerySpecs(mediaType: "movie", genres: ["Thriller"])
        XCTAssertEqual(oneGenreSpecs, [
            SimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "top", genre: "Thriller"),
            SimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "imdbRating", genre: "Thriller")
        ])

        let emptyGenreSpecs = SimilarTitlesLogic.buildQuerySpecs(mediaType: "film", genres: [])
        XCTAssertEqual(emptyGenreSpecs, [
            SimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "top", genre: ""),
            SimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "imdbRating", genre: "")
        ])

        let selfByImdb = CatalogItem(imdbId: "TT1160419", type: "movie", title: "Dune (Alt)", year: 2021, rating: "8.0", genres: ["Sci-Fi", "Adventure"])
        let selfByTitle = CatalogItem(imdbId: "tt9999991", type: "movie", title: "  dune ", year: 2021, rating: "8.0", genres: ["Sci-Fi", "Adventure"])
        let bestMatch = CatalogItem(imdbId: "tt15239678", type: "movie", title: "Dune: Part Two", year: 2024, rating: "8.6", genres: ["Sci-Fi", "Adventure"])
        let bestMatchDup = CatalogItem(imdbId: "imdb:tt15239678", type: "movie", title: "Dune: Part Two Dup", year: 2024, rating: "8.6", genres: ["Sci-Fi", "Adventure"])
        let mediumMatch = CatalogItem(imdbId: "tt0816692", type: "movie", title: "Interstellar", year: 2014, rating: "8.7", genres: ["Sci-Fi", "Drama"])
        let weakMatch = CatalogItem(imdbId: "tt0050083", type: "movie", title: "Old Comedy", year: 1965, rating: "5.8", genres: ["Comedy"])

        let ranked1 = SimilarTitlesLogic.rankSimilar(
            targetImdbId: "imdb:tt1160419",
            targetTitle: "Dune",
            targetType: "movie",
            targetGenres: ["Sci-Fi", "Adventure"],
            targetYear: 2021,
            candidates: [weakMatch, selfByImdb, selfByTitle, mediumMatch, bestMatch, bestMatchDup],
            sessionSeed: 0x00ab_cdef_1234_5678,
            limit: 18
        )
        let ranked2 = SimilarTitlesLogic.rankSimilar(
            targetImdbId: "imdb:tt1160419",
            targetTitle: "Dune",
            targetType: "movie",
            targetGenres: ["Sci-Fi", "Adventure"],
            targetYear: 2021,
            candidates: [weakMatch, selfByImdb, selfByTitle, mediumMatch, bestMatch, bestMatchDup],
            sessionSeed: 0x00ab_cdef_1234_5678,
            limit: 18
        )

        XCTAssertEqual(ranked1, ranked2)
        XCTAssertEqual(ranked1.map(\.imdbId), ["tt15239678", "tt0816692", "tt0050083"])

        let limited = SimilarTitlesLogic.rankSimilar(
            targetImdbId: "tt1160419",
            targetTitle: "Dune",
            targetType: "movie",
            targetGenres: ["Sci-Fi", "Adventure"],
            targetYear: 2021,
            candidates: [weakMatch, mediumMatch, bestMatch],
            sessionSeed: 0x00ab_cdef_1234_5678,
            limit: 2
        )
        XCTAssertEqual(limited.map(\.imdbId), ["tt15239678", "tt0816692"])
    }

    func testCatalogSearchRanksExactSeriesAheadOfEarlierMovies() {
        let movies = [
            makeItem(imdbId: "tt1", title: "In the Weeds", year: 2000),
            makeItem(imdbId: "tt2", title: "And the Weeds Grow Taller (2021)", year: 2021),
            makeItem(imdbId: "tt3", title: "Weeds of War: Episode 2", year: 2019),
        ]
        let series = [makeItem(imdbId: "tt0439100", type: "series", title: "Weeds", year: 2005)]
        let ranked = SearchRanking.rankCatalogItems(query: "weeds", items: movies + series)
        XCTAssertEqual(ranked.first?.imdbId, "tt0439100")
        XCTAssertEqual(ranked.map(\.imdbId), ["tt0439100", "tt3", "tt1", "tt2"])
    }

    func testCatalogSearchIgnoresLeadingArticleAndPrefersFewerExtraWords() {
        let items = [
            makeItem(imdbId: "m1", title: "The Office Christmas Party", year: 2016),
            makeItem(imdbId: "m2", title: "Office Space", year: 1999),
            makeItem(imdbId: "m3", title: "An Office Romance", year: 1977),
            makeItem(imdbId: "s1", type: "series", title: "The Office", year: 2005),
        ]
        let ranked = SearchRanking.rankCatalogItems(query: "the office", items: items)
        XCTAssertEqual(ranked.first?.imdbId, "s1")
        XCTAssertEqual(ranked[1].imdbId, "m2")
    }

    func testCatalogSearchQueryYearIsOptionalAndBreaksTies() {
        let items = [
            makeItem(imdbId: "d84", title: "Dune", year: 1984),
            makeItem(imdbId: "d21", title: "Dune", year: 2021),
            makeItem(imdbId: "dx", title: "Dune Drifter", year: 2020),
        ]
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "dune 2021", items: items).first?.imdbId, "d21")
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "Dune (1984)", items: items).first?.imdbId, "d84")
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "dune", items: items).last?.imdbId, "dx")
        XCTAssertEqual(
            SearchRanking.rankCatalogItems(query: "2021 dune", items: items).map(\.imdbId),
            SearchRanking.rankCatalogItems(query: "dune 2021", items: items).map(\.imdbId)
        )
        XCTAssertEqual(
            items.map { SearchRanking.catalogTitleRank(query: "2021 dune", item: $0) },
            items.map { SearchRanking.catalogTitleRank(query: "dune 2021", item: $0) }
        )
    }

    func testCatalogSearchIgnoresTitleYearWordsWithoutMetadata() {
        let items = [
            makeItem(imdbId: "msh", title: "Dune Messiah", year: nil),
            makeItem(imdbId: "d21", title: "Dune (2021)", year: nil),
        ]
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "dune", items: items).first?.imdbId, "d21")
    }

    func testCatalogSearchStripsOnlyTheOrAnFromMultiWordPhrases() {
        let quiet = [
            makeItem(imdbId: "qp", title: "Quiet Place", year: nil),
            makeItem(imdbId: "aqp", title: "A Quiet Place", year: nil),
        ]
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "a quiet place", items: quiet).first?.imdbId, "aqp")
        let bare = [
            makeItem(imdbId: "thing", title: "The Thing", year: nil),
            makeItem(imdbId: "the", title: "The", year: nil),
        ]
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "the", items: bare).first?.imdbId, "the")
        // #1043 src/search-query.js:59 at 6710417be: bare() strips only when the phrase has more than one word,
        // so a one-word "the" query stays "the": "The Thing" -> ["thing"] is a partial match (1000), "The" exact (5000).
        XCTAssertEqual(SearchRanking.catalogTitleRank(query: "the", item: bare[0]), 1000)
        XCTAssertEqual(SearchRanking.catalogTitleRank(query: "the", item: bare[1]), 5000)
        let office = [
            makeItem(imdbId: "os", title: "Office Space", year: nil),
            makeItem(imdbId: "an", title: "An Office", year: nil),
        ]
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "office", items: office).first?.imdbId, "an")
    }

    func testCatalogSearchSplitsOnUnicodePunctuation() {
        let items = [
            makeItem(imdbId: "x", title: "Spider Island", year: 2010),
            makeItem(imdbId: "y", title: "Spider\u{2010}Man", year: 2002),
        ]
        XCTAssertEqual(SearchRanking.rankCatalogItems(query: "spider-man", items: items).first?.imdbId, "y")
    }
}
