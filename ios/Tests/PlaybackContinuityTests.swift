import Foundation
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

final class PlaybackContinuityTests: XCTestCase {
    func testPlaybackStateParsesChaptersWithFallbackTitles() {
        let json: [String: Any] = [
            "positionMs": 12_000,
            "durationMs": 2_400_000,
            "playing": true,
            "chapters": [
                ["title": "Opening Credits", "startMs": 10_000, "endMs": 95_000],
                ["title": "", "startMs": 95_000]
            ]
        ]
        let state = PlaybackState.parse(json)
        XCTAssertEqual(state.chapters.count, 2)
        XCTAssertEqual(state.chapters[0].title, "Opening Credits")
        XCTAssertEqual(state.chapters[0].startMs, 10_000)
        XCTAssertEqual(state.chapters[0].endMs, 95_000)
        XCTAssertEqual(state.chapters[1].title, "Chapter 2")
        XCTAssertEqual(state.chapters[1].startMs, 95_000)
        XCTAssertNil(state.chapters[1].endMs)
    }

    func testNormalizeChaptersPrefersContainerAndResolvesMissingEnds() {
        let container = [
            PlayerChapter(title: "Part 2", startMs: 120_000, endMs: nil),
            PlayerChapter(title: "Intro", startMs: 0, endMs: nil)
        ]
        let discover = [
            DiscoverVideoChapter(title: "Discover Intro", startSec: 0, endSec: 30)
        ]
        let normalized = PlaybackContinuity.normalizeChapters(
            containerChapters: container,
            discoverChapters: discover,
            durationMs: 600_000
        )
        XCTAssertEqual(normalized.count, 2)
        XCTAssertEqual(normalized[0].title, "Intro")
        XCTAssertEqual(normalized[0].startMs, 0)
        XCTAssertEqual(normalized[0].endMs, 120_000)
        XCTAssertEqual(normalized[1].title, "Part 2")
        XCTAssertEqual(normalized[1].startMs, 120_000)
        XCTAssertEqual(normalized[1].endMs, 600_000)

        let fromDiscover = PlaybackContinuity.normalizeChapters(
            containerChapters: [],
            discoverChapters: [
                DiscoverVideoChapter(title: "Intro", startSec: 5, endSec: nil),
                DiscoverVideoChapter(title: "Main", startSec: 65, endSec: nil)
            ],
            durationMs: 300_000
        )
        XCTAssertEqual(fromDiscover.count, 2)
        XCTAssertEqual(fromDiscover[0].startMs, 5_000)
        XCTAssertEqual(fromDiscover[0].endMs, 65_000)
        XCTAssertEqual(fromDiscover[1].startMs, 65_000)
        XCTAssertEqual(fromDiscover[1].endMs, 300_000)
    }

    func testDetectSkipIntroAndRecapFromChapters() {
        let duration: Double = 45 * 60_000
        let chapters = [
            PlayerChapter(title: "Previously On", startMs: 0, endMs: 45_000),
            PlayerChapter(title: "Opening Theme", startMs: 120_000, endMs: 205_000),
            PlayerChapter(title: "Act 1", startMs: 205_000, endMs: 900_000)
        ]

        let recap = PlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 10_000,
            durationMs: duration,
            chapters: chapters,
            isEpisode: true
        )
        XCTAssertEqual(recap?.kind, .recap)
        XCTAssertEqual(recap?.label, "Skip Recap")
        XCTAssertEqual(recap?.targetMs, 45_000)
        XCTAssertEqual(recap?.actionIsNext, false)

        // Between recap and intro: no fallback should trigger because intro chapters exist.
        XCTAssertNil(
            PlaybackContinuity.detectSkipIntroPrompt(
                positionMs: 60_000,
                durationMs: duration,
                chapters: chapters,
                isEpisode: true
            )
        )

        let intro = PlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 135_000,
            durationMs: duration,
            chapters: chapters,
            isEpisode: true
        )
        XCTAssertEqual(intro?.kind, .intro)
        XCTAssertEqual(intro?.label, "Skip Intro")
        XCTAssertEqual(intro?.targetMs, 205_000)

        // Disappears within 1.5s of chapter end.
        XCTAssertNil(
            PlaybackContinuity.detectSkipIntroPrompt(
                positionMs: 204_000,
                durationMs: duration,
                chapters: chapters,
                isEpisode: true
            )
        )

        // Exact "OP 1" match works too.
        let opPrompt = PlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 15_000,
            durationMs: 24 * 60_000,
            chapters: [PlayerChapter(title: "OP 1", startMs: 10_000, endMs: 100_000)],
            isEpisode: true
        )
        XCTAssertEqual(opPrompt?.kind, .intro)
        XCTAssertEqual(opPrompt?.targetMs, 100_000)
    }

    func testDetectSkipIntroFallbackForEpisodesOnly() {
        let duration: Double = 30 * 60_000
        let atStart = PlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 0,
            durationMs: duration,
            chapters: [],
            isEpisode: true
        )
        XCTAssertEqual(atStart?.kind, .intro)
        XCTAssertEqual(atStart?.label, "Skip Intro")
        XCTAssertEqual(atStart?.targetMs, 85_000)

        let prompt = PlaybackContinuity.detectSkipIntroPrompt(
            positionMs: 20_000,
            durationMs: duration,
            chapters: [],
            isEpisode: true
        )
        XCTAssertEqual(prompt?.kind, .intro)
        XCTAssertEqual(prompt?.label, "Skip Intro")
        XCTAssertEqual(prompt?.targetMs, 105_000)

        // Automatically disappears once past the 95s intro window.
        XCTAssertNil(
            PlaybackContinuity.detectSkipIntroPrompt(
                positionMs: 95_000,
                durationMs: duration,
                chapters: [],
                isEpisode: true
            )
        )

        // Movies do not get timed Skip Intro fallback.
        XCTAssertNil(
            PlaybackContinuity.detectSkipIntroPrompt(
                positionMs: 20_000,
                durationMs: 120 * 60_000,
                chapters: [],
                isEpisode: false
            )
        )

        // Short clips (< 12 min) do not get timed Skip Intro fallback.
        XCTAssertNil(
            PlaybackContinuity.detectSkipIntroPrompt(
                positionMs: 20_000,
                durationMs: 10 * 60_000,
                chapters: [],
                isEpisode: true
            )
        )
    }

    func testDetectSkipCreditsAndNextEpisodeAndMoviesReturnNil() {
        let duration: Double = 42 * 60_000
        let chapters = [
            PlayerChapter(title: "Act 4", startMs: 1_500_000, endMs: 2_400_000),
            PlayerChapter(title: "End Credits", startMs: 2_400_000, endMs: duration)
        ]

        // Credits chapter match for episode with next queued.
        let credits = PlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: 2_410_000,
            durationMs: duration,
            chapters: chapters,
            isEpisode: true,
            isExternalVideo: false,
            hasNext: true,
            nextTitle: "Show · S01E02"
        )
        XCTAssertEqual(credits?.kind, .creditsNextEpisode)
        XCTAssertEqual(credits?.label, "Skip Credits · Next Episode")
        XCTAssertEqual(credits?.actionIsNext, true)

        // Movies (hasNext == false) NEVER get a next-episode prompt.
        XCTAssertNil(
            PlaybackContinuity.detectSkipCreditsOrNextPrompt(
                positionMs: 2_410_000,
                durationMs: duration,
                chapters: chapters,
                isEpisode: false,
                isExternalVideo: false,
                hasNext: false
            )
        )

        // Timed fallback for long episode (>= 15 min): remaining <= 60s.
        let longFallback = PlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: duration - 45_000,
            durationMs: duration,
            chapters: [],
            isEpisode: true,
            isExternalVideo: false,
            hasNext: true
        )
        XCTAssertEqual(longFallback?.kind, .creditsNextEpisode)
        XCTAssertEqual(longFallback?.label, "Next Episode")
        XCTAssertEqual(longFallback?.actionIsNext, true)

        // Timed fallback for shorter episode (4-15 min): remaining <= 30s.
        let shortDur: Double = 10 * 60_000
        XCTAssertNil(
            PlaybackContinuity.detectSkipCreditsOrNextPrompt(
                positionMs: shortDur - 45_000,
                durationMs: shortDur,
                chapters: [],
                isEpisode: true,
                isExternalVideo: false,
                hasNext: true
            )
        )
        let shortFallback = PlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: shortDur - 20_000,
            durationMs: shortDur,
            chapters: [],
            isEpisode: true,
            isExternalVideo: false,
            hasNext: true
        )
        XCTAssertEqual(shortFallback?.label, "Next Episode")

        // External video timed fallback: remaining <= 12s.
        let extDur: Double = 180_000
        let upNext = PlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: extDur - 8_000,
            durationMs: extDur,
            chapters: [],
            isEpisode: false,
            isExternalVideo: true,
            hasNext: true
        )
        XCTAssertEqual(upNext?.kind, .upNextVideo)
        XCTAssertEqual(upNext?.label, "Up Next")
        XCTAssertEqual(upNext?.actionIsNext, true)
    }

    func testRelatedVideoLoopPreventionAndLiveFiltering() {
        let related = [
            DiscoverRelatedItem(id: "yt:a", source: "youtube", title: "Already Watched Variant", creatorName: "C", url: "https://youtu.be/dQw4w9WgXcQ", thumbnail: "", durationSec: 212, isLive: false),
            DiscoverRelatedItem(id: "yt:live", source: "youtube", title: "Live Stream", creatorName: "C", url: "https://www.youtube.com/watch?v=12345678901", thumbnail: "", durationSec: nil, isLive: true),
            DiscoverRelatedItem(id: "yt:queued", source: "youtube", title: "Already In Queue", creatorName: "C", url: "https://www.youtube.com/watch?v=abcdefghijk", thumbnail: "", durationSec: 300, isLive: false),
            DiscoverRelatedItem(id: "yt:next1", source: "youtube", title: "Fresh Video 1", creatorName: "C", url: "https://www.youtube.com/watch?v=ZXCVBNMASDF", thumbnail: "", durationSec: 400, isLive: false),
            DiscoverRelatedItem(id: "yt:next1dup", source: "youtube", title: "Fresh Video 1 Dup", creatorName: "C", url: "https://youtu.be/ZXCVBNMASDF", thumbnail: "", durationSec: 400, isLive: false),
            DiscoverRelatedItem(id: "rumble:1", source: "rumble", title: "Fresh Rumble", creatorName: "R", url: "https://rumble.com/v12345-test.html", thumbnail: "", durationSec: 500, isLive: false)
        ]

        let filtered = PlaybackContinuity.filterUnseenRelatedVideos(
            related: related,
            watchedUrls: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
            existingQueueUrls: ["https://youtu.be/abcdefghijk"]
        )
        XCTAssertEqual(filtered.map(\.id), ["yt:next1", "rumble:1"])
    }

    func testSeriesOrderingExcludesSeasonZeroUnlessStartedInSeasonZero() {
        struct Ep: Equatable { let s: Int; let e: Int }
        let eps = [Ep(s: 2, e: 1), Ep(s: 0, e: 1), Ep(s: 1, e: 2), Ep(s: 1, e: 1)]

        let regular = PlaybackContinuity.orderedSeriesEpisodes(eps, startingSeason: 1, seasonOf: \.s, episodeOf: \.e)
        XCTAssertEqual(regular, [Ep(s: 1, e: 1), Ep(s: 1, e: 2), Ep(s: 2, e: 1)])

        let specials = PlaybackContinuity.orderedSeriesEpisodes(eps, startingSeason: 0, seasonOf: \.s, episodeOf: \.e)
        XCTAssertEqual(specials, [Ep(s: 0, e: 1), Ep(s: 1, e: 1), Ep(s: 1, e: 2), Ep(s: 2, e: 1)])
    }

    func testBannerAutoDismissConstants() {
        XCTAssertEqual(PlaybackContinuity.noticeAutoDismissNs, 4_500_000_000)
        XCTAssertEqual(PlaybackContinuity.errorAutoDismissNs, 6_500_000_000)
    }
}
