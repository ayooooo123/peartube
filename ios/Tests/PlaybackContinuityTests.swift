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

    // MARK: - Chapter navigation

    private let navChapters = [
        PlayerChapter(title: "Intro", startMs: 0, endMs: 60_000),
        PlayerChapter(title: "Act one", startMs: 60_000, endMs: 600_000),
        PlayerChapter(title: "End credits", startMs: 600_000, endMs: 1_000_000)
    ]

    func testChapterSegmentsAndCurrentIndex() {
        let segs = ChapterNav.segments(navChapters, durationMs: 1_000_000)
        XCTAssertEqual(segs.map(\.from), [0, 0.06, 0.6])
        XCTAssertEqual(segs.map(\.to), [0.06, 0.6, 1])
        XCTAssertTrue(ChapterNav.segments(Array(navChapters.prefix(1)), durationMs: 1_000_000).isEmpty)
        XCTAssertEqual(ChapterNav.currentIndex(navChapters, positionMs: 59_999), 0)
        XCTAssertEqual(ChapterNav.currentIndex(navChapters, positionMs: 60_000), 1)
        XCTAssertEqual(ChapterNav.currentIndex(navChapters, positionMs: 1_000_000), 2, "the last chapter keeps its final instant")
        XCTAssertEqual(ChapterNav.currentIndex([PlayerChapter(title: "A", startMs: 5_000, endMs: 9_000)], positionMs: 1_000), -1)
    }

    private let spacedChapters = [
        PlayerChapter(title: "A", startMs: 0, endMs: 10_000),
        PlayerChapter(title: "B", startMs: 20_000, endMs: 30_000)
    ]

    func testUncoveredTimeHasNoCurrentChapterAndStaysOnTheBar() {
        XCTAssertEqual(ChapterNav.currentIndex(spacedChapters, positionMs: 15_000), -1)
        XCTAssertEqual(ChapterNav.currentIndex(spacedChapters, positionMs: 45_000), -1)
        let segs = ChapterNav.segments(spacedChapters, durationMs: 60_000)
        XCTAssertEqual(segs.map(\.chapter), [0, -1, 1, -1])
        XCTAssertEqual(segs.map(\.to).last, 1)
        XCTAssertEqual(ChapterNav.shownIndex(spacedChapters, positionMs: 15_000), 1)
        XCTAssertEqual(ChapterNav.nowMode(spacedChapters, positionMs: 15_000), .upNext)
        XCTAssertEqual(ChapterNav.nowMode(spacedChapters, positionMs: 25_000), .now)
        XCTAssertEqual(ChapterNav.nowMode(spacedChapters, positionMs: 45_000), .ended)
        XCTAssertEqual(ChapterNav.snapTarget(spacedChapters, fromMs: 15_000, forward: false), 0)
    }

    func testNormalizeKeepsStoredEndsAndDropsDuplicatesAndStartsPastTheEnd() {
        let out = PlaybackContinuity.normalizeChapters(
            containerChapters: [
                PlayerChapter(title: "B", startMs: 20_000, endMs: 30_000),
                PlayerChapter(title: "A", startMs: 0, endMs: 10_000),
                PlayerChapter(title: "A again", startMs: 0, endMs: nil),
                PlayerChapter(title: "Overlong", startMs: 40_000, endMs: 90_000),
                PlayerChapter(title: "At the end", startMs: 60_000, endMs: nil)
            ],
            discoverChapters: [],
            durationMs: 60_000
        )
        XCTAssertEqual(out.map(\.title), ["A", "B", "Overlong"])
        XCTAssertEqual(out.map(\.endMs), [10_000, 30_000, 60_000])
    }

    func testChapterWatchedNeedsTheFurthestPositionAtTheEnd() {
        XCTAssertTrue(ChapterNav.isWatched(navChapters[1], furthestMs: 600_000, durationMs: 1_000_000))
        XCTAssertFalse(ChapterNav.isWatched(navChapters[1], furthestMs: 599_500, durationMs: 1_000_000))
        XCTAssertFalse(
            ChapterNav.isWatched(PlayerChapter(title: "Cold open", startMs: 0, endMs: 500), furthestMs: 0, durationMs: 60_000),
            "a 0.5 s chapter is not watched at position 0"
        )
    }

    func testFurthestPositionOnlyRisesAndKeepsNewestKeys() {
        var store = ChapterNav.recordFurthest([:], key: "disc:a", positionMs: 50_000, now: 1)
        store = ChapterNav.recordFurthest(store, key: "disc:a", positionMs: 20_000, now: 2)
        XCTAssertEqual(store["disc:a"], FurthestPosition(ms: 50_000, updatedAt: 1))
        store = ChapterNav.recordFurthest(store, key: "disc:b", positionMs: 10_000, now: 3, cap: 1)
        XCTAssertNil(store["disc:a"])
        XCTAssertEqual(store["disc:b"]?.ms, 10_000)
    }

    func testChapterTagsReuseSkipClassifiers() {
        XCTAssertEqual(PlaybackContinuity.chapterTag("Intro"), "Intro")
        XCTAssertEqual(PlaybackContinuity.chapterTag("Previously on"), "Recap")
        XCTAssertEqual(PlaybackContinuity.chapterTag("End credits"), "Credits")
        XCTAssertNil(PlaybackContinuity.chapterTag("Act one"))
    }

    func testStoryboardFrameCropsTheRightCell() {
        let sb = DiscoverStoryboard(width: 160, height: 90, cols: 5, rows: 5, count: 113, intervalMs: 10_000, sheets: ["/s0", "/s1", "/s2", "/s3", "/s4"])
        let frame = ChapterNav.storyboardFrame(sb, timeMs: 270_000)
        XCTAssertEqual(frame, ChapterFrame(url: "/s1", col: 2, row: 0, cols: 5, x: 320, y: 0, width: 160, height: 90))
        XCTAssertEqual(ChapterNav.storyboardFrame(sb, timeMs: 99_000_000)?.url, "/s4")
        XCTAssertNil(ChapterNav.storyboardFrame(nil, timeMs: 0))
        let source = StoryboardFrameSource(storyboard: sb)
        // Frame time is chapter start plus min(5 s, length / 4): 60 s + 5 s.
        XCTAssertEqual(source.frameFor(navChapters[1], durationMs: 1_000_000)?.col, 1)
        XCTAssertEqual(source.frameFor(navChapters[1], durationMs: 1_000_000)?.row, 1)
        XCTAssertNil(DiscoverStoryboard(json: ["width": 160, "height": 90, "cols": 5, "rows": 5, "count": 0, "intervalMs": 10_000, "sheets": ["/s0"]]))
    }

    func testChapterSnapTargets() {
        XCTAssertEqual(ChapterNav.snapTarget(navChapters, fromMs: 30_000, forward: true), 60_000)
        XCTAssertNil(ChapterNav.snapTarget(navChapters, fromMs: 700_000, forward: true))
        XCTAssertEqual(ChapterNav.snapTarget(navChapters, fromMs: 300_000, forward: false), 60_000)
        XCTAssertEqual(ChapterNav.snapTarget(navChapters, fromMs: 61_000, forward: false), 0)
    }

    func testSealedFurthestPositionsOpenOnlyUnderTheSameVaultKey() throws {
        let vmk = String(repeating: "ab", count: 32)
        let key = try XCTUnwrap(SealedFurthest.key(vmkHex: vmk))
        let store = ["ext:https://www.youtube.com/watch?v=AbCdEfGh123": FurthestPosition(ms: 61_000, updatedAt: 5)]
        let sealed = try SealedFurthest.seal(store, key: key)
        XCTAssertNil(sealed.range(of: Data("youtube".utf8)), "the title key is not readable at rest")
        XCTAssertEqual(SealedFurthest.open(sealed, key: try XCTUnwrap(SealedFurthest.key(vmkHex: vmk))), store)
        let other = try XCTUnwrap(SealedFurthest.key(vmkHex: String(repeating: "cd", count: 32)))
        XCTAssertNil(SealedFurthest.open(sealed, key: other), "another vault key cannot open the file")
        XCTAssertNil(SealedFurthest.key(vmkHex: "zz" + String(repeating: "ab", count: 31)))
        XCTAssertNil(SealedFurthest.key(vmkHex: "abcd"))
    }

    func testFurthestMigrationKeepsPlaintextUntilTheSealedCopyIsWritten() throws {
        let memory = ["a": FurthestPosition(ms: 10_000, updatedAt: 1)]
        let plaintext = ["a": FurthestPosition(ms: 50_000, updatedAt: 2), "b": FurthestPosition(ms: 7_000, updatedAt: 3)]
        struct WriteFailed: Error {}

        let noKey = SealedFurthest.migrate(memory, plaintext: plaintext, key: nil) { _ in XCTFail("nothing to write without a key") }
        XCTAssertFalse(noKey.sealed, "no key yet: the plaintext file must stay")
        XCTAssertEqual(noKey.store["a"]?.ms, 50_000)

        let key = try XCTUnwrap(SealedFurthest.key(vmkHex: String(repeating: "ab", count: 32)))
        let failed = SealedFurthest.migrate(memory, plaintext: plaintext, key: key) { _ in throw WriteFailed() }
        XCTAssertFalse(failed.sealed, "a failed write must keep the plaintext file")

        var written: Data?
        let done = SealedFurthest.migrate(memory, plaintext: plaintext, key: key) { written = $0 }
        XCTAssertTrue(done.sealed)
        XCTAssertEqual(SealedFurthest.open(try XCTUnwrap(written), key: key), done.store)
        XCTAssertEqual(done.store["b"]?.ms, 7_000)
    }
}
