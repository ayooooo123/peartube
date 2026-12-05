package com.peartube.app

import com.peartube.app.player.Chapter
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChapterNavTest {
    private val chapters = listOf(
        Chapter("Intro", 0L, 30_000L),
        Chapter("Main", 30_000L, 300_000L),
        Chapter("Previously on", 300_000L, 540_000L),
        Chapter("End credits", 540_000L, null),
    )

    @Test
    fun segmentsSplitTheBarAtChapterStarts() {
        val segs = chapterSegments(chapters, 600_000L)
        assertEquals(
            listOf(0f to 0.05f, 0.05f to 0.5f, 0.5f to 0.9f, 0.9f to 1f),
            segs.map { it.from to it.to },
        )
        assertTrue("one chapter needs no gaps", chapterSegments(chapters.take(1), 600_000L).isEmpty())
        assertTrue("no duration, no segments", chapterSegments(chapters, null).isEmpty())
    }

    @Test
    fun currentChapterFollowsPosition() {
        val late = listOf(Chapter("A", 10_000L, 100_000L), Chapter("B", 100_000L, null))
        assertEquals(-1, currentChapterIndex(late, 5_000L))
        assertEquals(0, currentChapterIndex(late, 10_000L))
        assertEquals(0, currentChapterIndex(late, 99_999L))
        assertEquals(1, currentChapterIndex(late, 100_000L))
    }

    @Test
    fun watchedReadsFurthestPositionWithOneSecondSlack() {
        assertTrue(isChapterWatched(chapters[0], 29_500L, 600_000L))
        assertFalse(isChapterWatched(chapters[0], 28_900L, 600_000L))
        assertFalse("a chapter in progress is not watched", isChapterWatched(chapters[1], 120_000L, 600_000L))
        assertTrue("the open-ended last chapter ends at the duration", isChapterWatched(chapters[3], 599_500L, 600_000L))
        assertFalse(isChapterWatched(chapters[3], 599_500L, null))
    }

    @Test
    fun furthestPositionNeverGoesDownAndSurvivesARoundTrip() {
        val first = WatchProgress.next(null, "k", "youtube:a", 90_000L, 600_000L, 1L)
        val back = WatchProgress.next(first, "k", "youtube:a", 30_000L, 600_000L, 2L)
        assertEquals("the resume point follows the seek back", 30_000L, back.positionMs)
        assertEquals("the furthest position stays", 90_000L, back.furthestMs)
        assertEquals(back, WatchProgress.from(back.json()))
        val legacy = WatchProgress.from(JSONObject("""{"entryKey":"k","id":"i","positionMs":5000}"""))
        assertEquals("old records start from their resume point", 5_000L, legacy.furthestMs)
    }

    @Test
    fun tagsReuseTheSkipClassifiers() {
        assertEquals(listOf("Intro", null, "Recap", "Credits"), chapters.map { chapterTag(it.title) })
        assertEquals("Intro", chapterTag("Opening credits"))
    }

    @Test
    fun storyboardCropsTheCellForATime() {
        val sb = VideoStoryboard(160, 90, 5, 5, 60, 10_000L, listOf("/s0", "/s1", "/s2"))
        assertEquals(ChapterFrame("/s0", 0, 0, 5, 0, 0, 160, 90), storyboardFrame(sb, 0L))
        assertEquals("frame 7 is row 1, column 2", ChapterFrame("/s0", 2, 1, 5, 320, 90, 160, 90), storyboardFrame(sb, 72_000L))
        assertEquals("frame 26 is on the second sheet", ChapterFrame("/s1", 1, 0, 5, 160, 0, 160, 90), storyboardFrame(sb, 265_000L))
        assertEquals("past the end clamps to the last frame", "/s2", storyboardFrame(sb, 9_999_000L)?.url)
        assertNull("a missing sheet falls back", storyboardFrame(sb.copy(sheets = listOf("/s0")), 300_000L))
        assertNull(storyboardFrame(null, 0L))
    }

    @Test
    fun frameSourceUsesATimeInsideTheChapterAndFallsBackWithoutStoryboard() {
        val sb = VideoStoryboard(160, 90, 5, 5, 60, 10_000L, listOf("/s0", "/s1", "/s2"))
        assertEquals("5 s into Main is frame 3", 3, StoryboardFrameSource(sb).frameFor(chapters[1], 600_000L)?.col)
        assertNull(StoryboardFrameSource(null).frameFor(chapters[1], 600_000L))
    }

    @Test
    fun storyboardParsesFromTheWatchReply() {
        val json = JSONObject(
            """{"id":"youtube:x","storyboard":{"width":160,"height":90,"cols":5,"rows":5,"count":60,"intervalMs":10000,"sheets":["/v1/discover/thumb/aa","/v1/discover/thumb/bb"]}}""",
        )
        val sb = DiscoverWatchResult.from(json).storyboard
        assertEquals(VideoStoryboard(160, 90, 5, 5, 60, 10_000L, listOf("/v1/discover/thumb/aa", "/v1/discover/thumb/bb")), sb)
        assertNull(DiscoverWatchResult.from(JSONObject("""{"id":"y","storyboard":{"width":0,"sheets":["/a"]}}""")).storyboard)
    }

    @Test
    fun snapScrubMovesBetweenChapterStarts() {
        assertEquals(30_000L, chapterSnapTarget(chapters, 10_000L, forward = true))
        assertNull("no chapter after the last start", chapterSnapTarget(chapters, 560_000L, forward = true))
        assertEquals("deep in a chapter goes to its start", 30_000L, chapterSnapTarget(chapters, 120_000L, forward = false))
        assertEquals("just after a start goes to the previous chapter", 0L, chapterSnapTarget(chapters, 31_000L, forward = false))
    }
}
