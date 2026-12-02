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
}
