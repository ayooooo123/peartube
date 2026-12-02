package com.peartube.app

import com.peartube.app.player.Chapter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackContinuityTest {

    @Test
    fun normalizePlaybackChaptersPrefersContainerAndFillsMissingEnds() {
        val container = listOf(
            Chapter(title = "Opening Credits", startMs = 30_000L, endMs = null),
            Chapter(title = "Cold Open", startMs = 0L, endMs = null),
            Chapter(title = "Act One", startMs = 115_000L, endMs = null),
        )
        val discover = listOf(
            VideoChapter(title = "Ignored", startSec = 0L, endSec = 60L),
        )
        val normalized = normalizePlaybackChapters(container, discover, durationMs = 2_400_000L)
        assertEquals(3, normalized.size)
        assertEquals("Cold Open", normalized[0].title)
        assertEquals(0L, normalized[0].startMs)
        assertEquals(30_000L, normalized[0].endMs)
        assertEquals("Opening Credits", normalized[1].title)
        assertEquals(30_000L, normalized[1].startMs)
        assertEquals(115_000L, normalized[1].endMs)
        assertEquals("Act One", normalized[2].title)
        assertEquals(2_400_000L, normalized[2].endMs)
    }

    @Test
    fun normalizePlaybackChaptersMapsDiscoverChaptersWhenContainerEmpty() {
        val discover = listOf(
            VideoChapter(title = "Intro", startSec = 0L, endSec = null),
            VideoChapter(title = "Main Topic", startSec = 45L, endSec = 300L),
            VideoChapter(title = "Outro", startSec = 300L, endSec = null),
        )
        val normalized = normalizePlaybackChapters(emptyList(), discover, durationMs = 360_000L)
        assertEquals(3, normalized.size)
        assertEquals(0L, normalized[0].startMs)
        assertEquals(45_000L, normalized[0].endMs)
        assertEquals(45_000L, normalized[1].startMs)
        assertEquals(300_000L, normalized[1].endMs)
        assertEquals(300_000L, normalized[2].startMs)
        assertEquals(360_000L, normalized[2].endMs)
    }

    @Test
    fun detectSkipIntroPromptHandlesIntroRecapAndAnimeOpChapters() {
        val chapters = normalizePlaybackChapters(
            containerChapters = listOf(
                Chapter(title = "Previously On", startMs = 0L, endMs = 40_000L),
                Chapter(title = "OP 1", startMs = 120_000L, endMs = 210_000L),
                Chapter(title = "Episode", startMs = 210_000L, endMs = 1_300_000L),
            ),
            discoverChapters = emptyList(),
            durationMs = 1_440_000L,
        )

        val recap = detectSkipIntroPrompt(10_000L, 1_440_000L, chapters, isEpisode = true)
        assertNotNull(recap)
        assertEquals(SkipPromptKind.Recap, recap?.kind)
        assertEquals("Skip Recap", recap?.label)
        assertEquals(40_000L, recap?.targetMs)
        assertFalse(recap?.actionIsNext ?: true)

        // Between recap and OP: no fallback prompt should appear when intro chapter exists
        assertNull(detectSkipIntroPrompt(60_000L, 1_440_000L, chapters, isEpisode = true))

        // Inside OP chapter
        val op = detectSkipIntroPrompt(130_000L, 1_440_000L, chapters, isEpisode = true)
        assertNotNull(op)
        assertEquals(SkipPromptKind.Intro, op?.kind)
        assertEquals("Skip Intro", op?.label)
        assertEquals(210_000L, op?.targetMs)

        // Last 1.5s of OP chapter no longer prompts
        assertNull(detectSkipIntroPrompt(209_000L, 1_440_000L, chapters, isEpisode = true))
    }

    @Test
    fun detectSkipIntroFallbackAppliesToEpisodesOnlyNotMovies() {
        val epDuration = 45L * 60_000L
        // Shows immediately when the episode starts (0ms)
        val atStart = detectSkipIntroPrompt(0L, epDuration, emptyList(), isEpisode = true)
        assertNotNull(atStart)
        assertEquals(SkipPromptKind.Intro, atStart?.kind)
        assertEquals("Skip Intro", atStart?.label)
        assertEquals(85_000L, atStart?.targetMs)

        // Within 0s..95s window for episode >= 12min
        val prompt = detectSkipIntroPrompt(20_000L, epDuration, emptyList(), isEpisode = true)
        assertNotNull(prompt)
        assertEquals(SkipPromptKind.Intro, prompt?.kind)
        assertEquals("Skip Intro", prompt?.label)
        assertEquals(105_000L, prompt?.targetMs)

        // Automatically disappears once past the 95s intro window
        assertNull(detectSkipIntroPrompt(95_000L, epDuration, emptyList(), isEpisode = true))

        // Movies NEVER show time-based Skip Intro fallback
        assertNull(detectSkipIntroPrompt(20_000L, 120L * 60_000L, emptyList(), isEpisode = false))

        // Short episode (< 12 min) does not show time-based fallback
        assertNull(detectSkipIntroPrompt(20_000L, 10L * 60_000L, emptyList(), isEpisode = true))
    }

    @Test
    fun detectSkipCreditsAndUpNextPromptsForEpisodesAndExternalVideos() {
        val dur = 2_400_000L // 40 min
        val chapters = normalizePlaybackChapters(
            containerChapters = listOf(
                Chapter(title = "Main", startMs = 0L, endMs = 2_280_000L),
                Chapter(title = "End Credits", startMs = 2_280_000L, endMs = dur),
            ),
            discoverChapters = emptyList(),
            durationMs = dur,
        )

        // Without next item -> null (movies / final episodes stop cleanly)
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = 2_300_000L,
                durationMs = dur,
                chapters = chapters,
                isEpisode = true,
                isExternalVideo = false,
                hasNext = false,
                nextTitle = "",
            ),
        )

        // With next item in End Credits chapter
        val creditsPrompt = detectSkipCreditsOrNextPrompt(
            positionMs = 2_290_000L,
            durationMs = dur,
            chapters = chapters,
            isEpisode = true,
            isExternalVideo = false,
            hasNext = true,
            nextTitle = "Show · S01E02",
        )
        assertNotNull(creditsPrompt)
        assertEquals(SkipPromptKind.CreditsNextEpisode, creditsPrompt?.kind)
        assertEquals("Skip Credits · Next Episode", creditsPrompt?.label)
        assertTrue(creditsPrompt?.actionIsNext ?: false)
        assertEquals("Show · S01E02", creditsPrompt?.subtitle)

        // Fallback for chapterless long episode in final 60s
        val fallbackEp = detectSkipCreditsOrNextPrompt(
            positionMs = dur - 45_000L,
            durationMs = dur,
            chapters = emptyList(),
            isEpisode = true,
            isExternalVideo = false,
            hasNext = true,
            nextTitle = "Show · S01E03",
        )
        assertNotNull(fallbackEp)
        assertEquals(SkipPromptKind.CreditsNextEpisode, fallbackEp?.kind)
        assertEquals("Next Episode", fallbackEp?.label)
        assertTrue(fallbackEp?.actionIsNext ?: false)

        // Fallback for external video (YouTube/Rumble) in final 12s
        val ytDur = 300_000L // 5 min
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = ytDur - 20_000L,
                durationMs = ytDur,
                chapters = emptyList(),
                isEpisode = false,
                isExternalVideo = true,
                hasNext = true,
                nextTitle = "Related Talk",
            ),
        )
        val ytPrompt = detectSkipCreditsOrNextPrompt(
            positionMs = ytDur - 10_000L,
            durationMs = ytDur,
            chapters = emptyList(),
            isEpisode = false,
            isExternalVideo = true,
            hasNext = true,
            nextTitle = "Related Talk",
        )
        assertNotNull(ytPrompt)
        assertEquals(SkipPromptKind.UpNextVideo, ytPrompt?.kind)
        assertEquals("Up Next", ytPrompt?.label)
        assertTrue(ytPrompt?.actionIsNext ?: false)
        assertEquals("Related Talk", ytPrompt?.subtitle)
    }

    @Test
    fun relatedDiscoverItemsDeduplicateExcludeLiveWatchedAndPreventLoops() {
        val watched = LinkedHashSet<String>()
        recordWatchedDiscoverUrl(watched, "https://youtube.com/watch?v=watched1/")

        val related = listOf(
            DiscoverItem(id = "live", source = "youtube", title = "Live Stream", url = "https://youtube.com/watch?v=live1", isLive = true),
            DiscoverItem(id = "blank", source = "youtube", title = "No URL", url = "   "),
            DiscoverItem(id = "audio", source = "soundcloud", title = "Track", url = "https://soundcloud.com/a/b", audioOnly = true),
            DiscoverItem(id = "curr", source = "youtube", title = "Current", url = "https://youtube.com/watch?v=current"),
            DiscoverItem(id = "prev", source = "youtube", title = "Already Watched", url = "https://YOUTUBE.COM/watch?v=watched1"),
            DiscoverItem(id = "next1", source = "youtube", title = "Next 1", url = "https://youtube.com/watch?v=next1"),
            DiscoverItem(id = "next1-dup", source = "youtube", title = "Next 1 Dup", url = "https://youtube.com/watch?v=next1/"),
            DiscoverItem(id = "next2", source = "rumble", title = "Next 2", url = "https://rumble.com/v2"),
        )

        val filtered = buildRelatedDiscoverQueueItems(
            related = related,
            currentUrl = "https://youtube.com/watch?v=current/",
            watchedUrls = watched,
        )
        assertEquals(listOf("next1", "next2"), filtered.map { it.id })

        // Verify VideoQueueLogic discover queue build & append without looping
        val watch1 = DiscoverWatchResult(
            id = "current",
            source = "youtube",
            title = "Current Video",
            webpageUrl = "https://youtube.com/watch?v=current",
            related = related,
        )
        val queue1 = VideoQueueLogic.buildDiscoverQueue(watch1, watched)
        assertEquals(3, queue1.items.size)
        assertEquals(0, queue1.currentIndex)
        assertEquals("https://youtube.com/watch?v=current", queue1.currentItem?.discoverUrl)
        assertEquals("https://youtube.com/watch?v=next1", queue1.nextItem?.discoverUrl)
        assertTrue(queue1.nextItem?.isDiscoverVideo ?: false)

        // Advance to next1 and append its related items (containing loop back to current & next2 + brand new next3)
        recordWatchedDiscoverUrl(watched, "https://youtube.com/watch?v=current")
        recordWatchedDiscoverUrl(watched, "https://youtube.com/watch?v=next1")
        val advanced = VideoQueueLogic.advance(queue1)
        assertNotNull(advanced)
        val watch2 = DiscoverWatchResult(
            id = "next1",
            source = "youtube",
            title = "Next 1",
            webpageUrl = "https://youtube.com/watch?v=next1",
            related = listOf(
                DiscoverItem(id = "loop", source = "youtube", title = "Loop Back", url = "https://youtube.com/watch?v=current"),
                DiscoverItem(id = "dup-in-queue", source = "rumble", title = "Already Queued", url = "https://rumble.com/v2"),
                DiscoverItem(id = "next3", source = "youtube", title = "Next 3", url = "https://youtube.com/watch?v=next3"),
            ),
        )
        val appended = VideoQueueLogic.appendDiscoverRelated(advanced ?: return, watch2, watched)
        assertEquals(
            listOf(
                "https://youtube.com/watch?v=current",
                "https://youtube.com/watch?v=next1",
                "https://rumble.com/v2",
                "https://youtube.com/watch?v=next3",
            ),
            appended.items.map { it.discoverUrl },
        )
    }

    @Test
    fun bannerAutoDismissConstantsAreSensible() {
        assertEquals(4_500L, NOTICE_BANNER_AUTO_DISMISS_MS)
        assertEquals(6_500L, ERROR_BANNER_AUTO_DISMISS_MS)
        assertTrue(ERROR_BANNER_AUTO_DISMISS_MS > NOTICE_BANNER_AUTO_DISMISS_MS)
    }

    @Test
    fun fallbackNextEpisodeQueueSeedsSeriesWithoutCatalogMetadata() {
        assertEquals(1 to 7, VideoQueueLogic.parseSeasonEpisodeFromTitle("Dragon Ball S01E07"))
        assertEquals(3 to 2, VideoQueueLogic.parseSeasonEpisodeFromTitle("Show 3x02"))
        assertNull(VideoQueueLogic.parseSeasonEpisodeFromTitle("Inception 2010"))

        val pair = VideoQueueLogic.buildFallbackNextEpisodeQueue(
            imdbId = "tt0088509",
            showTitle = "Dragon Ball S01E01",
            year = 1986,
            season = 1,
            episode = 1,
        )
        assertEquals(2, pair.size)
        assertEquals("Dragon Ball · S01E01", pair[0].title)
        assertEquals("Dragon Ball · S01E02", pair[1].title)
        assertEquals("imdb:tt0088509:s01e02", pair[1].id)
        assertEquals("tt0088509", pair[1].imdbId)
        assertEquals(1, pair[1].season)
        assertEquals(2, pair[1].episode)

        val started = VideoQueueLogic.start(pair, startIndex = 0, shuffle = false, label = "Dragon Ball")
        assertTrue(started.hasNext)
        assertEquals(2, started.nextItem?.episode)
        assertTrue(VideoQueueLogic.buildFallbackNextEpisodeQueue("tt0088509", "Dragon Ball", 1986, 1, 0).isEmpty())
    }
}
