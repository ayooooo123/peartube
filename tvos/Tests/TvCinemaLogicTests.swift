import XCTest
@testable import PearTubeTV

final class TvCinemaLogicTests: XCTestCase {
    func testParseRuntimeAndFormatDurationShort() {
        XCTAssertEqual(TvClockLogic.parseRuntimeMs("127 min"), 127 * 60_000)
        XCTAssertEqual(TvClockLogic.parseRuntimeMs("2h 53m"), 173 * 60_000)
        XCTAssertEqual(TvClockLogic.parseRuntimeMs("45"), 45 * 60_000)
        XCTAssertNil(TvClockLogic.parseRuntimeMs(""))
        XCTAssertNil(TvClockLogic.parseRuntimeMs("N/A"))

        XCTAssertEqual(TvClockLogic.formatDurationShort(173 * 60_000), "2h 53m")
        XCTAssertEqual(TvClockLogic.formatDurationShort(60 * 60_000), "1h")
        XCTAssertEqual(TvClockLogic.formatDurationShort(42 * 60_000), "42m")
    }

    func testFormatSeekDeltaAndProgressiveStepAcceleration() {
        XCTAssertEqual(TvClockLogic.formatSeekDelta(10_000), "+10s")
        XCTAssertEqual(TvClockLogic.formatSeekDelta(-30_000), "-30s")
        XCTAssertEqual(TvClockLogic.formatSeekDelta(60_000), "+1m")
        XCTAssertEqual(TvClockLogic.formatSeekDelta(-90_000), "-1m 30s")

        XCTAssertEqual(TvClockLogic.seekStepMs(repeatCount: 0), 10_000)
        XCTAssertEqual(TvClockLogic.seekStepMs(repeatCount: 4), 30_000)
        XCTAssertEqual(TvClockLogic.seekStepMs(repeatCount: 9), 60_000)
        XCTAssertEqual(TvClockLogic.seekStepMs(repeatCount: 15), 120_000)
    }

    func testEndsAtFormatting() {
        let utc = TimeZone(secondsFromGMT: 0) ?? .current
        var comps = DateComponents()
        comps.year = 2026
        comps.month = 5
        comps.day = 10
        comps.hour = 20
        comps.minute = 15
        comps.timeZone = utc
        let now = Calendar(identifier: .gregorian).date(from: comps) ?? Date()
        let ends = TvClockLogic.formatEndsAt(now: now, remainingMs: 90 * 60_000, is24Hour: false, timeZone: utc)
        XCTAssertEqual(ends, "Ends at 9:45 PM")
        let ends24 = TvClockLogic.formatEndsAt(now: now, remainingMs: 90 * 60_000, is24Hour: true, timeZone: utc)
        XCTAssertEqual(ends24, "Ends at 21:45")
        XCTAssertNil(TvClockLogic.formatEndsAt(now: now, remainingMs: 0, is24Hour: false, timeZone: utc))
    }

    func testShelfCountsDeduplicationAndPaginationMerge() {
        XCTAssertEqual(TvShelfLogic.homeShelfSpecs.count, 20)
        XCTAssertEqual(TvShelfLogic.discoverMovieShelfSpecs.count, 16)
        XCTAssertEqual(TvShelfLogic.discoverSeriesShelfSpecs.count, 14)

        let a = TvCatalogItem(id: "tt1", imdbId: "tt0000001", type: "movie", title: "Dune")
        let b = TvCatalogItem(id: "tt2", imdbId: "tt0000002", type: "movie", title: "Arrival")
        let c = TvCatalogItem(id: "tt3", imdbId: "tt0000003", type: "movie", title: "Interstellar")

        let shelves = [
            TvCatalogShelf(id: "s1", title: "S1", type: "movie", list: "top", genre: "", items: [a, b, a]),
            TvCatalogShelf(id: "s2", title: "S2", type: "movie", list: "top", genre: "Sci-Fi", items: [b, c])
        ]
        let deduped = TvShelfLogic.deduplicateShelves(shelves)
        XCTAssertEqual(deduped[0].items.map(\.imdbId), ["tt0000001", "tt0000002"])
        XCTAssertEqual(deduped[1].items.map(\.imdbId), ["tt0000003"])

        let merged = TvShelfLogic.mergePageItems(existing: [a], incoming: [a, b, c], globalExcludedIds: ["tt0000002"])
        XCTAssertEqual(merged.map(\.imdbId), ["tt0000001", "tt0000003"])
    }

    func testExtensiveWatchHistoryCapacityFiltersAndRoundTrip() {
        XCTAssertGreaterThanOrEqual(TvRecentWatchLogic.maxItems, 200)
        let first = TvRecentWatchItem(
            id: "cat:tt1",
            kind: "catalog",
            title: "Dune",
            imdbId: "tt1",
            mediaType: "movie",
            backdropUrl: "https://images.metahub.space/background/large/tt1/img",
            positionMs: 1_200_000,
            durationMs: 9_000_000,
            watchedAtMs: 1_000_000
        )
        let second = TvRecentWatchItem(
            id: "ext:yt1",
            kind: "external_video",
            title: "Tech Review",
            mediaType: "video",
            positionMs: 595_000,
            durationMs: 600_000,
            watchedAtMs: 2_000_000
        )
        var list = TvRecentWatchLogic.upsert(existing: [], incoming: first)
        list = TvRecentWatchLogic.upsert(existing: list, incoming: second)
        list = TvRecentWatchLogic.upsert(
            existing: list,
            incoming: TvRecentWatchItem(id: "cat:tt1", title: "Dune", positionMs: 2_400_000, durationMs: 9_000_000, watchedAtMs: 3_000_000)
        )
        XCTAssertEqual(list.map(\.id), ["cat:tt1", "ext:yt1"])
        XCTAssertEqual(list[0].positionMs, 2_400_000)
        XCTAssertEqual(list[0].backdropUrl, "https://images.metahub.space/background/large/tt1/img")

        XCTAssertEqual(TvRecentWatchLogic.filter(items: list, by: .all).count, 2)
        XCTAssertEqual(TvRecentWatchLogic.filter(items: list, by: .inProgress).map(\.id), ["cat:tt1"])
        XCTAssertEqual(TvRecentWatchLogic.filter(items: list, by: .moviesAndShows).map(\.id), ["cat:tt1"])
        XCTAssertEqual(TvRecentWatchLogic.filter(items: list, by: .videos).map(\.id), ["ext:yt1"])

        let now: Int64 = 1_700_000_000_000
        XCTAssertEqual(TvRecentWatchLogic.formatWatchedAgo(watchedAtMs: now - 30_000, nowMs: now), "Just now")
        XCTAssertEqual(TvRecentWatchLogic.formatWatchedAgo(watchedAtMs: now - 15 * 60_000, nowMs: now), "15m ago")
        XCTAssertEqual(TvRecentWatchLogic.formatWatchedAgo(watchedAtMs: now - 3 * 3_600_000, nowMs: now), "3h ago")
        XCTAssertEqual(TvRecentWatchLogic.formatWatchedAgo(watchedAtMs: now - 30 * 3_600_000, nowMs: now), "Yesterday")
        XCTAssertEqual(TvRecentWatchLogic.formatWatchedAgo(watchedAtMs: now - 4 * 86_400_000, nowMs: now), "4d ago")

        let decoded = TvRecentWatchLogic.decodeJSON(TvRecentWatchLogic.encodeJSON(list))
        XCTAssertEqual(decoded, list)
        XCTAssertEqual(TvRecentWatchLogic.remove(existing: decoded, id: "cat:tt1").map(\.id), ["ext:yt1"])
    }

    func testSearchHistoryDedupeSuggestionsAndRoundTrip() {
        var hist = TvSearchHistoryLogic.record(existing: [], rawQuery: "a", nowMs: 10)
        XCTAssertTrue(hist.isEmpty)
        hist = TvSearchHistoryLogic.record(existing: hist, rawQuery: "  Sci-Fi  ", nowMs: 100)
        hist = TvSearchHistoryLogic.record(existing: hist, rawQuery: "Action", nowMs: 200)
        hist = TvSearchHistoryLogic.record(existing: hist, rawQuery: "sci-fi", nowMs: 300)
        XCTAssertEqual(hist.map(\.query), ["sci-fi", "Action"])

        hist = TvSearchHistoryLogic.record(existing: hist, rawQuery: "Sci-Fi Classics", nowMs: 400)
        let suggestions = TvSearchHistoryLogic.matchingSuggestions(existing: hist, prefix: "sci")
        XCTAssertEqual(suggestions.map(\.query), ["Sci-Fi Classics", "sci-fi"])

        let decoded = TvSearchHistoryLogic.decodeJSON(TvSearchHistoryLogic.encodeJSON(hist))
        XCTAssertEqual(decoded, hist)
        XCTAssertEqual(TvSearchHistoryLogic.remove(existing: decoded, query: "SCI-FI").map(\.query), ["Sci-Fi Classics", "Action"])
    }

    func testLoopbackURLPortRebasingAcrossRestarts() {
        let rebased = TvArtworkURL.resolveLoopbackURL(
            "http://127.0.0.1:41234/v1/discover/thumb?url=abc",
            relayUrl: "http://127.0.0.1:52999"
        )
        XCTAssertEqual(rebased, "http://127.0.0.1:52999/v1/discover/thumb?url=abc")
        XCTAssertEqual(
            TvArtworkURL.resolveLoopbackURL("https://images.metahub.space/background/large/tt1/img", relayUrl: "http://127.0.0.1:52999"),
            "https://images.metahub.space/background/large/tt1/img"
        )
    }

    func testRecentWatchResumePositionEpisodeResolutionAndEpisodeSwitchReset() {
        XCTAssertEqual(TvRecentWatchLogic.normalizeImdbId("imdb:TT1234567:s01e02"), "tt1234567")
        XCTAssertEqual(TvRecentWatchLogic.stripEpisodeSuffix("Dragon Ball Super: Beerus S01E02"), "Dragon Ball Super: Beerus")
        XCTAssertEqual(TvRecentWatchLogic.stripEpisodeSuffix("Dune"), "Dune")

        XCTAssertFalse(TvRecentWatchLogic.isResumable(positionMs: 4_000, durationMs: 1_000_000))
        XCTAssertTrue(TvRecentWatchLogic.isResumable(positionMs: 187_000, durationMs: 1_397_000))
        XCTAssertFalse(TvRecentWatchLogic.isResumable(positionMs: 1_375_000, durationMs: 1_397_000))
        XCTAssertFalse(TvRecentWatchLogic.isResumable(positionMs: 970_000, durationMs: 1_000_000))
        XCTAssertTrue(TvRecentWatchLogic.isResumable(positionMs: 45_000, durationMs: 0))

        let ep2 = TvRecentWatchItem(
            id: "cat:tt35891234",
            kind: "catalog",
            title: "Dragon Ball Super: Beerus S01E02",
            imdbId: "tt35891234",
            mediaType: "series",
            season: 1,
            episode: 2,
            positionMs: 187_000,
            durationMs: 1_397_000,
            watchedAtMs: 1_000
        )
        let finishedMovie = TvRecentWatchItem(
            id: "cat:tt0000099",
            kind: "catalog",
            title: "Finished Film",
            imdbId: "tt0000099",
            mediaType: "movie",
            positionMs: 5_980_000,
            durationMs: 6_000_000,
            watchedAtMs: 800
        )
        let list = [ep2, finishedMovie]

        XCTAssertEqual(
            TvRecentWatchLogic.resumePositionMs(items: list, imdbId: "imdb:tt35891234", season: 1, episode: 2),
            187_000
        )
        XCTAssertEqual(
            TvRecentWatchLogic.resumePositionMs(items: list, imdbId: "tt35891234", season: 1, episode: 1),
            0
        )
        XCTAssertEqual(
            TvRecentWatchLogic.resumePositionMs(items: list, imdbId: "tt0000099"),
            0
        )

        let latest = TvRecentWatchLogic.latestWatchedForImdb(list, imdbId: "imdb:tt35891234")
        XCTAssertEqual(latest, ep2)
        let resolvedFromRecent = TvRecentWatchLogic.resolveResumeEpisode(routeSeason: nil, routeEpisode: nil, recent: latest)
        XCTAssertEqual(resolvedFromRecent.season, 1)
        XCTAssertEqual(resolvedFromRecent.episode, 2)
        let resolvedFromRoute = TvRecentWatchLogic.resolveResumeEpisode(routeSeason: 2, routeEpisode: 5, recent: latest)
        XCTAssertEqual(resolvedFromRoute.season, 2)
        XCTAssertEqual(resolvedFromRoute.episode, 5)

        var sameEpIncoming = ep2
        sameEpIncoming.positionMs = 0
        sameEpIncoming.durationMs = 0
        sameEpIncoming.watchedAtMs = 2_000
        let sameEp = TvRecentWatchLogic.upsert(existing: list, incoming: sameEpIncoming)
        XCTAssertEqual(sameEp.first?.positionMs, 187_000)
        XCTAssertEqual(sameEp.first?.durationMs, 1_397_000)

        var nextEpIncoming = ep2
        nextEpIncoming.title = "Dragon Ball Super: Beerus S01E03"
        nextEpIncoming.season = 1
        nextEpIncoming.episode = 3
        nextEpIncoming.positionMs = 0
        nextEpIncoming.durationMs = 0
        nextEpIncoming.watchedAtMs = 3_000
        let nextEp = TvRecentWatchLogic.upsert(existing: sameEp, incoming: nextEpIncoming)
        XCTAssertEqual(nextEp.first?.season, 1)
        XCTAssertEqual(nextEp.first?.episode, 3)
        XCTAssertEqual(nextEp.first?.positionMs, 0)
        XCTAssertEqual(nextEp.first?.durationMs, 0)
    }

    func testSessionShuffleDeterminismSeedVarianceAndPaginationStability() {
        let empty: [TvCatalogItem] = []
        XCTAssertEqual(TvShelfLogic.shuffleForSession(empty, sessionSeed: 99, scopeKey: "home:p0"), [])

        let single = [TvCatalogItem(id: "tt1", imdbId: "tt0000001", type: "movie", title: "Single")]
        XCTAssertEqual(TvShelfLogic.shuffleForSession(single, sessionSeed: 99, scopeKey: "home:p0"), single)

        let items = (1...20).map { i in
            TvCatalogItem(id: "id\(i)", imdbId: String(format: "tt%07d", i), type: "movie", title: "Film \(i)")
        }

        let run1 = TvShelfLogic.shuffleForSession(items, sessionSeed: 0x1122_3344_5566_7788, scopeKey: "home_trending_movies:p0")
        let run2 = TvShelfLogic.shuffleForSession(items, sessionSeed: 0x1122_3344_5566_7788, scopeKey: "home_trending_movies:p0")
        XCTAssertEqual(run1, run2)
        XCTAssertEqual(Set(run1.map(\.imdbId)), Set(items.map(\.imdbId)))
        XCTAssertNotEqual(run1.map(\.imdbId), items.map(\.imdbId))

        let otherSeed = TvShelfLogic.shuffleForSession(items, sessionSeed: 0x8877_6655_4433_2211, scopeKey: "home_trending_movies:p0")
        XCTAssertNotEqual(run1.map(\.imdbId), otherSeed.map(\.imdbId))

        let otherScope = TvShelfLogic.shuffleForSession(items, sessionSeed: 0x1122_3344_5566_7788, scopeKey: "home_scifi_movies:p0")
        XCTAssertNotEqual(run1.map(\.imdbId), otherScope.map(\.imdbId))

        let page1 = Array(run1.prefix(10))
        let page2 = (11...25).map { i in
            TvCatalogItem(id: "id\(i)", imdbId: String(format: "tt%07d", i), type: "movie", title: "Film \(i)")
        }
        let shuffledPage2 = TvShelfLogic.shuffleForSession(page2, sessionSeed: 0x1122_3344_5566_7788, scopeKey: "home_trending_movies:skip:20")
        let merged = TvShelfLogic.mergePageItems(existing: page1, incoming: shuffledPage2)
        XCTAssertEqual(Array(merged.prefix(page1.count)), page1)
        XCTAssertEqual(merged.count, Set(merged.map(TvShelfLogic.normalizedKey)).count)
    }

    func testTvSimilarListsArePinnedOnlyAfterAFinalEngineAnswer() {
        XCTAssertFalse(TvSimilarTitlesLogic.canPinSimilar(engineProvisional: true))
        XCTAssertFalse(TvSimilarTitlesLogic.canPinSimilar(engineProvisional: nil))
        XCTAssertTrue(TvSimilarTitlesLogic.canPinSimilar(engineProvisional: false))
    }

    func testTvSimilarTitlesQuerySpecsAndRanking() {
        XCTAssertEqual(TvSimilarTitlesLogic.canonicalGenre(for: "Science Fiction"), "Sci-Fi")
        XCTAssertEqual(TvSimilarTitlesLogic.canonicalGenre(for: "Romance"), "Romance")
        XCTAssertEqual(TvSimilarTitlesLogic.canonicalGenre(for: "Western"), "Western")

        let twoGenres = TvSimilarTitlesLogic.buildQuerySpecs(mediaType: "series", genres: ["Crime", "Drama", "Thriller"])
        XCTAssertEqual(twoGenres, [
            TvSimilarTitlesLogic.SimilarQuerySpec(type: "series", list: "top", genre: "Crime"),
            TvSimilarTitlesLogic.SimilarQuerySpec(type: "series", list: "imdbRating", genre: "Crime"),
            TvSimilarTitlesLogic.SimilarQuerySpec(type: "series", list: "top", genre: "Drama")
        ])

        let oneGenre = TvSimilarTitlesLogic.buildQuerySpecs(mediaType: "movie", genres: ["Horror"])
        XCTAssertEqual(oneGenre, [
            TvSimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "top", genre: "Horror"),
            TvSimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "imdbRating", genre: "Horror")
        ])

        let noGenres = TvSimilarTitlesLogic.buildQuerySpecs(mediaType: "movie", genres: [])
        XCTAssertEqual(noGenres, [
            TvSimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "top", genre: ""),
            TvSimilarTitlesLogic.SimilarQuerySpec(type: "movie", list: "imdbRating", genre: "")
        ])

        let selfByImdb = TvCatalogItem(id: "1", imdbId: "TT0903747", type: "series", title: "Breaking Bad Copy", year: 2008, rating: "9.5", genres: ["Crime", "Drama"])
        let selfByTitle = TvCatalogItem(id: "2", imdbId: "tt9999998", type: "series", title: " breaking bad ", year: 2008, rating: "9.5", genres: ["Crime", "Drama"])
        let bestMatch = TvCatalogItem(id: "3", imdbId: "tt3032476", type: "series", title: "Better Call Saul", year: 2015, rating: "9.0", genres: ["Crime", "Drama"])
        let bestMatchDup = TvCatalogItem(id: "4", imdbId: "imdb:tt3032476", type: "series", title: "Better Call Saul Dup", year: 2015, rating: "9.0", genres: ["Crime", "Drama"])
        let mediumMatch = TvCatalogItem(id: "5", imdbId: "tt0306414", type: "series", title: "The Wire", year: 2002, rating: "9.3", genres: ["Crime", "Thriller"])
        let weakMatch = TvCatalogItem(id: "6", imdbId: "tt0098904", type: "series", title: "Sitcom", year: 1989, rating: "6.0", genres: ["Comedy"])

        let ranked1 = TvSimilarTitlesLogic.rankSimilar(
            targetImdbId: "imdb:tt0903747",
            targetTitle: "Breaking Bad",
            targetType: "series",
            targetGenres: ["Crime", "Drama"],
            targetYear: 2008,
            candidates: [weakMatch, selfByImdb, selfByTitle, mediumMatch, bestMatch, bestMatchDup],
            sessionSeed: 0x0bad_f00d_cafe_babe,
            limit: 18
        )
        let ranked2 = TvSimilarTitlesLogic.rankSimilar(
            targetImdbId: "imdb:tt0903747",
            targetTitle: "Breaking Bad",
            targetType: "series",
            targetGenres: ["Crime", "Drama"],
            targetYear: 2008,
            candidates: [weakMatch, selfByImdb, selfByTitle, mediumMatch, bestMatch, bestMatchDup],
            sessionSeed: 0x0bad_f00d_cafe_babe,
            limit: 18
        )

        XCTAssertEqual(ranked1, ranked2)
        XCTAssertEqual(ranked1.map(\.imdbId), ["tt3032476", "tt0306414", "tt0098904"])

        let limited = TvSimilarTitlesLogic.rankSimilar(
            targetImdbId: "tt0903747",
            targetTitle: "Breaking Bad",
            targetType: "series",
            targetGenres: ["Crime", "Drama"],
            targetYear: 2008,
            candidates: [weakMatch, mediumMatch, bestMatch],
            sessionSeed: 0x0bad_f00d_cafe_babe,
            limit: 2
        )
        XCTAssertEqual(limited.map(\.imdbId), ["tt3032476", "tt0306414"])
    }
}
