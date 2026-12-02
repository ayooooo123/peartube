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
}
