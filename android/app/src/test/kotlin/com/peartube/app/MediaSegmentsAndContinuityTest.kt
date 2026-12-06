package com.peartube.app

import com.peartube.app.player.Chapter
import com.peartube.app.player.PlayerState
import com.peartube.shared.mapLoopbackRouteToHrpc
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaSegmentsAndContinuityTest {

    @Test
    fun parsesNormalizedSegmentsJsonAndRejectsInvalidSpans() {
        val raw = JSONObject(
            """
            {
              "imdbId": "TT0903747",
              "season": 1,
              "episode": 2,
              "isMovie": false,
              "source": "introdb",
              "intro": { "startMs": 135000, "endMs": 215000 },
              "recap": { "startMs": 5000, "endMs": 5000 },
              "outro": { "startMs": 2500000, "endMs": 2680000 },
              "postCredits": { "startMs": -10, "endMs": 2690000 },
              "noIntro": false,
              "noRecap": true,
              "noOutro": false
            }
            """.trimIndent(),
        )
        val parsed = MediaSegments.fromJson(raw)
        assertEquals("tt0903747", parsed.imdbId)
        assertEquals(1, parsed.season)
        assertEquals(2, parsed.episode)
        assertFalse(parsed.isMovie)
        assertEquals("introdb", parsed.source)
        assertEquals(MediaSegmentSpan(135_000L, 215_000L), parsed.intro)
        assertNull(parsed.recap)
        assertEquals(MediaSegmentSpan(2_500_000L, 2_680_000L), parsed.outro)
        assertNull(parsed.postCredits)
        assertFalse(parsed.noIntro)
        assertTrue(parsed.noRecap)
        assertFalse(parsed.noOutro)
        assertTrue(parsed.hasAnySegmentOrFlag)
    }

    @Test
    fun mapsSegmentsRouteToHrpcAndEnforcesBoundedTimeout() {
        val mapped = mapLoopbackRouteToHrpc(
            method = "GET",
            rawPath = "/v1/meta/segments?imdbId=tt0903747&season=1&episode=3",
        )
        assertNotNull(mapped)
        assertEquals("meta.segments", mapped?.first)
        assertEquals("tt0903747", mapped?.second?.optString("imdbId"))
        assertEquals("1", mapped?.second?.optString("season"))
        assertEquals("3", mapped?.second?.optString("episode"))
        assertTrue(LoopbackApi.shouldEnforceHrpcReadTimeout("meta.segments"))
        // Client timeout must exceed worst-case backend sequential budget (3s peer + 5s IntroDB = 8s).
        assertTrue(SEGMENTS_HRPC_TIMEOUT_MS >= 9_000)
        assertTrue(SEGMENTS_OUTER_TIMEOUT_MS > SEGMENTS_HRPC_TIMEOUT_MS)
    }

    @Test
    fun introDbSegmentsTakePrecedenceOverChaptersAndSuppressColdOpenFallback() {
        val dur = 45L * 60_000L
        val competingChapters = listOf(
            Chapter(title = "Opening", startMs = 10_000L, endMs = 70_000L),
            Chapter(title = "Main", startMs = 70_000L, endMs = dur),
        )
        val segments = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 1,
            source = "introdb",
            intro = MediaSegmentSpan(startMs = 180_000L, endMs = 240_000L),
            recap = MediaSegmentSpan(startMs = 0L, endMs = 30_000L),
        )

        // Recap fires inside verified recap span
        val recap = detectSkipIntroPrompt(10_000L, dur, competingChapters, isEpisode = true, segments = segments)
        assertEquals(SkipPromptKind.Recap, recap?.kind)
        assertEquals(30_000L, recap?.targetMs)

        // During cold open (50s, inside competing "Opening" chapter but before verified 180s intro):
        // verified IntroDB intro MUST override the competing chapter and suppress fallback.
        assertNull(detectSkipIntroPrompt(50_000L, dur, competingChapters, isEpisode = true, segments = segments))

        // Inside verified intro span (even past 95s cold open!)
        val intro = detectSkipIntroPrompt(185_000L, dur, competingChapters, isEpisode = true, segments = segments)
        assertEquals(SkipPromptKind.Intro, intro?.kind)
        assertEquals("Skip Intro", intro?.label)
        assertEquals(240_000L, intro?.targetMs)
        assertEquals("segment:intro:180000:240000", intro?.key)

        // Confirmed noIntro suppresses bogus timer and chapter fallbacks
        val noIntroSegs = MediaSegments(imdbId = "tt0903747", season = 1, episode = 2, noIntro = true)
        val introChapters = listOf(Chapter(title = "Main Titles", startMs = 10_000L, endMs = 70_000L))
        assertNull(detectSkipIntroPrompt(20_000L, dur, introChapters, isEpisode = true, segments = noIntroSegs))

        // Subsecond / <= 1.5s intro or recap spans must NOT emit a prompt that could backward-seek.
        val tinySpanSegs = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 3,
            source = "introdb",
            recap = MediaSegmentSpan(startMs = 2_000L, endMs = 2_600L),
            intro = MediaSegmentSpan(startMs = 10_000L, endMs = 10_400L),
        )
        assertNull(detectSkipIntroPrompt(2_100L, dur, emptyList(), isEpisode = true, segments = tinySpanSegs))
        assertNull(detectSkipIntroPrompt(10_100L, dur, emptyList(), isEpisode = true, segments = tinySpanSegs))
        assertNull(detectSkipIntroPrompt(10_500L, dur, emptyList(), isEpisode = true, segments = tinySpanSegs))
    }

    @Test
    fun recapChapterDoesNotSuppressIntroFallbackAndBroadenedRegexMatchesCommonTitles() {
        val dur = 45L * 60_000L
        val recapOnly = listOf(
            Chapter(title = "Previously On", startMs = 0L, endMs = 30_000L),
            Chapter(title = "Act One", startMs = 30_000L, endMs = dur),
        )
        // Inside recap -> Skip Recap
        val recap = detectSkipIntroPrompt(10_000L, dur, recapOnly, isEpisode = true)
        assertEquals(SkipPromptKind.Recap, recap?.kind)
        // Right after recap ends (40s < 95s) -> fallback Skip Intro MUST still show
        val afterRecap = detectSkipIntroPrompt(40_000L, dur, recapOnly, isEpisode = true)
        assertNotNull(afterRecap)
        assertEquals(SkipPromptKind.Intro, afterRecap?.kind)
        assertEquals("fallback:intro", afterRecap?.key)

        // Broadened INTRO_CHAPTER_REGEX matches Main Titles, Show Open, Titles, and 5s title cards
        for (title in listOf("Main Titles", "Main Title", "Titles", "Show Open", "Opening Titles", "Opening Theme")) {
            val chaps = listOf(
                Chapter(title = "Cold Open", startMs = 0L, endMs = 120_000L),
                Chapter(title = title, startMs = 120_000L, endMs = 125_000L), // 5s title card (>= 4s min)
                Chapter(title = "Main", startMs = 125_000L, endMs = dur),
            )
            val hit = detectSkipIntroPrompt(121_000L, dur, chaps, isEpisode = true)
            assertNotNull("Expected intro match for chapter title '$title'", hit)
            assertEquals(SkipPromptKind.Intro, hit?.kind)
            assertEquals(125_000L, hit?.targetMs)
        }
    }

    @Test
    fun creditsDetectionHonorsIntroDbOutroNoOutroWidenedWindowAndLatePreviewChapter() {
        val dur = 50L * 60_000L // 50 min episode (10% = 300s -> capped at 240s = 4 min)

        // 1. Verified IntroDB outro overrides competing credits chapters and stops before post-credits scene
        val competingCredits = listOf(
            Chapter(title = "Main", startMs = 0L, endMs = dur - 300_000L),
            Chapter(title = "End Credits", startMs = dur - 300_000L, endMs = dur),
        )
        val segsWithOutro = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 1,
            source = "introdb",
            outro = MediaSegmentSpan(startMs = dur - 150_000L, endMs = dur - 60_000L),
            postCredits = MediaSegmentSpan(startMs = dur - 60_000L, endMs = dur),
        )
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 180_000L,
                durationMs = dur,
                chapters = competingCredits,
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
                segments = segsWithOutro,
            ),
        )
        val segPrompt = detectSkipCreditsOrNextPrompt(
            positionMs = dur - 140_000L,
            durationMs = dur,
            chapters = competingCredits,
            isEpisode = true,
            isExternalVideo = false,
            hasNext = true,
            nextTitle = "Show · S01E02",
            segments = segsWithOutro,
        )
        assertNotNull(segPrompt)
        assertEquals(SkipPromptKind.CreditsNextEpisode, segPrompt?.kind)
        assertTrue(segPrompt?.actionIsNext == true)
        assertEquals("segment:outro:${dur - 150_000L}", segPrompt?.key)

        // Past outro.endMs (during post-credits scene) -> prompt must hide so post-credits isn't covered.
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 55_000L,
                durationMs = dur,
                chapters = competingCredits,
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
                segments = segsWithOutro,
            ),
        )

        // 1b. Overlapping outro and postCredits: postCredits takes priority and suppresses card during overlap.
        val overlappingPostCredits = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 1,
            source = "introdb",
            outro = MediaSegmentSpan(startMs = dur - 180_000L, endMs = dur - 20_000L),
            postCredits = MediaSegmentSpan(startMs = dur - 70_000L, endMs = dur - 10_000L),
        )
        assertNotNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 100_000L,
                durationMs = dur,
                chapters = competingCredits,
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
                segments = overlappingPostCredits,
            ),
        )
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 50_000L,
                durationMs = dur,
                chapters = competingCredits,
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
                segments = overlappingPostCredits,
            ),
        )

        // 1c. Post-credits-only result (outro == null) suppresses competing End Credits chapter inside postCredits.
        val postCreditsOnly = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 1,
            source = "introdb",
            outro = null,
            postCredits = MediaSegmentSpan(startMs = dur - 90_000L, endMs = dur - 20_000L),
        )
        assertNotNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 150_000L,
                durationMs = dur,
                chapters = competingCredits,
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
                segments = postCreditsOnly,
            ),
        )
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 60_000L,
                durationMs = dur,
                chapters = competingCredits,
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
                segments = postCreditsOnly,
            ),
        )

        // 2. Confirmed noOutro suppresses fallback credits prompt
        val segsNoOutro = MediaSegments(imdbId = "tt0903747", season = 1, episode = 1, noOutro = true)
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 30_000L,
                durationMs = dur,
                chapters = emptyList(),
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
                segments = segsNoOutro,
            ),
        )

        // 3. Widened fallback window for 50-min chapterless episode: capped at 240s (4 min)
        assertNull(
            detectSkipCreditsOrNextPrompt(
                positionMs = dur - 260_000L,
                durationMs = dur,
                chapters = emptyList(),
                isEpisode = true,
                isExternalVideo = false,
                hasNext = true,
                nextTitle = "Show · S01E02",
            ),
        )
        val widened = detectSkipCreditsOrNextPrompt(
            positionMs = dur - 200_000L,
            durationMs = dur,
            chapters = emptyList(),
            isEpisode = true,
            isExternalVideo = false,
            hasNext = true,
            nextTitle = "Show · S01E02",
        )
        assertNotNull(widened)
        assertEquals(SkipPromptKind.CreditsNextEpisode, widened?.kind)
        assertEquals("fallback:next-episode", widened?.key)

        // 4. Very late Preview chapter (last 15s) does NOT suppress widened credits fallback at -120s
        val latePreviewChaps = listOf(
            Chapter(title = "Main", startMs = 0L, endMs = dur - 15_000L),
            Chapter(title = "Next Episode Preview", startMs = dur - 15_000L, endMs = dur),
        )
        val beforeLatePreview = detectSkipCreditsOrNextPrompt(
            positionMs = dur - 120_000L,
            durationMs = dur,
            chapters = latePreviewChaps,
            isEpisode = true,
            isExternalVideo = false,
            hasNext = true,
            nextTitle = "Show · S01E02",
        )
        assertNotNull(beforeLatePreview)
        assertEquals("fallback:next-episode", beforeLatePreview?.key)
    }

    @Test
    fun parsesNativePresentationTelemetryFieldsFromPlayerStateJson() {
        val raw = """
            {
              "positionMs": 20100,
              "durationMs": 2700000,
              "playing": true,
              "buffering": false,
              "ended": false,
              "error": null,
              "tracks": [],
              "chapters": [],
              "audio": null,
              "subtitle": null,
              "videoWidth": 1920,
              "videoHeight": 1080,
              "videoPixelAspect": null,
              "videoFps": 23.976,
              "videoDecoder": "c2.mtk.hevc",
              "videoDynamicRange": "SDR",
              "videoBitDepth": 8,
              "videoChroma": "4:2:0",
              "audioOutput": "PCM",
              "droppedFrames": 0,
              "presentedFrames": 42,
              "presentedSeekGeneration": 2,
              "requestedSeekGeneration": 2,
              "lastPresentedPtsMs": 20050
            }
        """.trimIndent()
        val parsed = PlayerState.parse(raw)
        assertEquals(42L, parsed.presentedFrames)
        assertEquals(2L, parsed.presentedSeekGeneration)
        assertEquals(2L, parsed.requestedSeekGeneration)
        assertEquals(20_050L, parsed.lastPresentedPtsMs)
    }
}
