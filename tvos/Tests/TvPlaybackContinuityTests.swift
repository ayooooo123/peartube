import XCTest
@testable import PearTubeTV

final class TvPlaybackContinuityTests: XCTestCase {
    func testSkipIntroChapterAndFallback() {
        let duration: Double = 40 * 60_000
        let chapters = [
            TvPlayerChapter(title: "Recap", startMs: 0, endMs: 40_000),
            TvPlayerChapter(title: "Opening Credits", startMs: 100_000, endMs: 185_000)
        ]

        let recap = TvPlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 12_000,
            durationMs: duration,
            chapters: chapters,
            isEpisode: true
        )
        XCTAssertEqual(recap?.kind, .recap)
        XCTAssertEqual(recap?.label, "Skip Recap")
        XCTAssertEqual(recap?.targetMs, 40_000)

        let intro = TvPlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 110_000,
            durationMs: duration,
            chapters: chapters,
            isEpisode: true
        )
        XCTAssertEqual(intro?.kind, .intro)
        XCTAssertEqual(intro?.label, "Skip Intro")
        XCTAssertEqual(intro?.targetMs, 185_000)

        let fallback = TvPlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 15_000,
            durationMs: duration,
            chapters: [],
            isEpisode: true
        )
        XCTAssertEqual(fallback?.label, "Skip Intro")
        XCTAssertEqual(fallback?.targetMs, 100_000)

        XCTAssertNil(
            TvPlaybackContinuity.detectSkipIntroPrompt(
                positionMs: 15_000,
                durationMs: 120 * 60_000,
                chapters: [],
                isEpisode: false
            )
        )
    }

    func testSkipCreditsAndMoviesReturnNil() {
        let duration: Double = 45 * 60_000
        let chapters = [
            TvPlayerChapter(title: "Closing Credits", startMs: 2_550_000, endMs: nil)
        ]
        let prompt = TvPlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: 2_560_000,
            durationMs: duration,
            chapters: chapters,
            isEpisode: true,
            isExternalVideo: false,
            hasNext: true
        )
        XCTAssertEqual(prompt?.kind, .creditsNextEpisode)
        XCTAssertEqual(prompt?.label, "Skip Credits · Next Episode")
        XCTAssertEqual(prompt?.actionIsNext, true)

        XCTAssertNil(
            TvPlaybackContinuity.detectSkipCreditsOrNextPrompt(
                positionMs: 2_560_000,
                durationMs: duration,
                chapters: chapters,
                isEpisode: false,
                isExternalVideo: false,
                hasNext: false
            )
        )
    }

    func testBuildSeriesQueueMergesLocalAndMultiSeasonCatalogAndExcludesSpecials() {
        let localS1E1 = TvLibraryEntry(
            key: "lib-s1e1",
            mediaId: "imdb:tt0903747:s01e01",
            title: "Breaking Bad S01E01",
            year: "2008",
            season: 1,
            episode: 1,
            streamUrl: "http://127.0.0.1:8174/v1/blob/1",
            sizeBytes: 1_000_000,
            isAudio: false
        )
        let catalogEps = [
            TvCatalogEpisode(id: "tt0903747:0:1", season: 0, episode: 1, title: "Special", overview: "", thumbnail: "", released: ""),
            TvCatalogEpisode(id: "tt0903747:1:1", season: 1, episode: 1, title: "Pilot", overview: "", thumbnail: "", released: ""),
            TvCatalogEpisode(id: "tt0903747:1:2", season: 1, episode: 2, title: "Cat's in the Bag", overview: "", thumbnail: "", released: ""),
            TvCatalogEpisode(id: "tt0903747:2:1", season: 2, episode: 1, title: "Seven Thirty-Seven", overview: "", thumbnail: "", released: "")
        ]

        let built = TvPlaybackContinuity.buildSeriesQueue(
            imdbId: "tt0903747",
            seriesTitle: "Breaking Bad",
            year: 2008,
            fallbackBackdrop: "",
            startingSeason: 1,
            startingEpisode: 2,
            catalogEpisodes: catalogEps,
            localEntries: [localS1E1]
        )
        XCTAssertEqual(built.items.map(\.episodeCode), ["S01E01", "S01E02", "S02E01"])
        XCTAssertEqual(built.startIndex, 1)
        XCTAssertEqual(built.items[0].libraryEntry?.key, "lib-s1e1")
        XCTAssertEqual(built.items[0].episodeTitle, "Pilot")
        XCTAssertNil(built.items[2].libraryEntry)

        // Starting in Season 0 retains Season 0 specials.
        let specialBuilt = TvPlaybackContinuity.buildSeriesQueue(
            imdbId: "tt0903747",
            seriesTitle: "Breaking Bad",
            year: 2008,
            fallbackBackdrop: "",
            startingSeason: 0,
            startingEpisode: 1,
            catalogEpisodes: catalogEps,
            localEntries: [localS1E1]
        )
        XCTAssertEqual(specialBuilt.items.map(\.episodeCode), ["S00E01", "S01E01", "S01E02", "S02E01"])
        XCTAssertEqual(specialBuilt.startIndex, 0)
    }

    func testAutoDismissDurations() {
        XCTAssertEqual(TvPlaybackContinuity.noticeAutoDismissNs, 4_500_000_000)
        XCTAssertEqual(TvPlaybackContinuity.errorAutoDismissNs, 6_500_000_000)
    }

    // MARK: - Chapter navigation

    private let navChapters = [
        TvPlayerChapter(title: "Intro", startMs: 0, endMs: 60_000),
        TvPlayerChapter(title: "Act one", startMs: 60_000, endMs: 600_000),
        TvPlayerChapter(title: "End credits", startMs: 600_000, endMs: 1_000_000)
    ]

    func testChapterSegmentsCurrentAndWatched() {
        let segs = TvChapterNav.segments(navChapters, durationMs: 1_000_000)
        XCTAssertEqual(segs.map(\.from), [0, 0.06, 0.6])
        XCTAssertTrue(TvChapterNav.segments(Array(navChapters.prefix(1)), durationMs: 1_000_000).isEmpty)
        XCTAssertEqual(TvChapterNav.currentIndex(navChapters, positionMs: 60_000), 1)
        XCTAssertTrue(TvChapterNav.isWatched(navChapters[1], furthestMs: 600_000, durationMs: 1_000_000))
        XCTAssertFalse(TvChapterNav.isWatched(navChapters[1], furthestMs: 599_500, durationMs: 1_000_000))
        XCTAssertFalse(
            TvChapterNav.isWatched(TvPlayerChapter(title: "Cold open", startMs: 0, endMs: 500), furthestMs: 0, durationMs: 60_000),
            "a 0.5 s chapter is not watched at position 0"
        )
    }

    private let spacedChapters = [
        TvPlayerChapter(title: "A", startMs: 0, endMs: 10_000),
        TvPlayerChapter(title: "B", startMs: 20_000, endMs: 30_000)
    ]

    func testUncoveredTimeHasNoCurrentChapterAndStaysOnTheBar() {
        XCTAssertEqual(TvChapterNav.currentIndex(spacedChapters, positionMs: 15_000), -1)
        XCTAssertEqual(TvChapterNav.currentIndex(spacedChapters, positionMs: 30_000), 1, "the last chapter keeps its final instant")
        XCTAssertEqual(TvChapterNav.currentIndex(spacedChapters, positionMs: 45_000), -1)
        XCTAssertEqual(TvChapterNav.segments(spacedChapters, durationMs: 60_000).map(\.chapter), [0, -1, 1, -1])
        XCTAssertEqual(TvChapterNav.shownIndex(spacedChapters, positionMs: 15_000), 1)
        XCTAssertEqual(TvChapterNav.nowMode(spacedChapters, positionMs: 15_000), .upNext)
        XCTAssertEqual(TvChapterNav.nowMode(spacedChapters, positionMs: 45_000), .ended)
        XCTAssertEqual(TvChapterNav.snapTarget(spacedChapters, fromMs: 15_000, forward: false), 0)
    }

    func testNormalizeKeepsStoredEndsAndDropsDuplicatesAndStartsPastTheEnd() {
        let out = TvPlaybackContinuity.normalizeChapters(
            [
                TvPlayerChapter(title: "B", startMs: 20_000, endMs: 30_000),
                TvPlayerChapter(title: "A", startMs: 0, endMs: 10_000),
                TvPlayerChapter(title: "A again", startMs: 0, endMs: nil),
                TvPlayerChapter(title: "Overlong", startMs: 40_000, endMs: 90_000),
                TvPlayerChapter(title: "At the end", startMs: 60_000, endMs: nil)
            ],
            durationMs: 60_000
        )
        XCTAssertEqual(out.map(\.title), ["A", "B", "Overlong"])
        XCTAssertEqual(out.map(\.endMs), [10_000, 30_000, 60_000])
    }

    func testChapterSnapTargets() {
        XCTAssertEqual(TvChapterNav.snapTarget(navChapters, fromMs: 30_000, forward: true), 60_000)
        XCTAssertNil(TvChapterNav.snapTarget(navChapters, fromMs: 700_000, forward: true))
        XCTAssertEqual(TvChapterNav.snapTarget(navChapters, fromMs: 300_000, forward: false), 60_000)
        XCTAssertEqual(TvChapterNav.snapTarget(navChapters, fromMs: 61_000, forward: false), 0)
    }

    func testScrubSnapsOnAPressStepsOnAHoldAndPreviewsNeighbours() {
        let snap = { (from: Double, forward: Bool, held: Bool) in
            TvChapterNav.scrubTarget(self.navChapters, fromMs: from, forward: forward, held: held, stepMs: 10_000, durationMs: 1_000_000)
        }
        XCTAssertEqual(snap(30_000, true, false), 60_000, "a press snaps to the next start")
        XCTAssertEqual(snap(700_000, true, false), 700_000, "past the last start a press stays")
        XCTAssertEqual(snap(30_000, false, false), 0)
        XCTAssertEqual(snap(60_000, true, true), 70_000, "a hold steps finely")
        XCTAssertEqual(snap(995_000, true, true), 1_000_000, "a hold stops at the end")
        XCTAssertEqual(snap(5_000, false, true), 0)

        let mid = TvChapterNav.previewIndices(navChapters, targetMs: 60_000)
        XCTAssertEqual(mid?.prev, 0)
        XCTAssertEqual(mid?.current, 1)
        XCTAssertEqual(mid?.next, 2)
        let first = TvChapterNav.previewIndices(navChapters, targetMs: 0)
        XCTAssertNil(first?.prev)
        XCTAssertEqual(first?.next, 1)
        XCTAssertNil(TvChapterNav.previewIndices(navChapters, targetMs: 650_000)?.next, "the last chapter has no right neighbour")
        XCTAssertNil(TvChapterNav.previewIndices([], targetMs: 0))
        XCTAssertNil(TvFallbackFrameSource().frame(for: navChapters[0], durationMs: 1_000_000), "tvOS tiles fall back")
    }

    func testDownOnTheFocusedSeekBarOpensTheChapterRail() {
        XCTAssertEqual(TvChapterNav.scrubBarAction(.down, hasChapters: true), .openRail, "the bar advertises ▼ All chapters")
        XCTAssertEqual(TvChapterNav.scrubBarAction(.down, hasChapters: false), .focusEngine)
        XCTAssertEqual(TvChapterNav.scrubBarAction(.up, hasChapters: true), .focusEngine, "Up reaches the transport buttons")
        XCTAssertEqual(TvChapterNav.scrubBarAction(.left, hasChapters: true), .step(forward: false))
        XCTAssertEqual(TvChapterNav.scrubBarAction(.right, hasChapters: false), .step(forward: true))
    }

    func testFurthestPositionOnlyRises() {
        var store = TvChapterNav.recordFurthest([:], key: "a", positionMs: 50_000, now: 1)
        store = TvChapterNav.recordFurthest(store, key: "a", positionMs: 20_000, now: 2)
        XCTAssertEqual(store["a"], TvFurthestPosition(ms: 50_000, updatedAt: 1))
        store = TvChapterNav.recordFurthest(store, key: "b", positionMs: 10_000, now: 3, cap: 1)
        XCTAssertNil(store["a"])
    }

    func testChapterTagsReuseSkipClassifiers() {
        XCTAssertEqual(TvPlaybackContinuity.chapterTag("Intro"), "Intro")
        XCTAssertEqual(TvPlaybackContinuity.chapterTag("Recap"), "Recap")
        XCTAssertEqual(TvPlaybackContinuity.chapterTag("End credits"), "Credits")
        XCTAssertNil(TvPlaybackContinuity.chapterTag("Act one"))
    }
}
