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
        val spaced = normalizePlaybackChapters(
            listOf(Chapter("A", 0L, 10_000L), Chapter("B", 20_000L, 30_000L)),
            emptyList(),
            60_000L,
        )
        assertEquals(-1, currentChapterIndex(spaced, 15_000L))
        assertEquals(1, currentChapterIndex(spaced, 20_000L))
        assertEquals("the last chapter keeps its final instant", 1, currentChapterIndex(spaced, 30_000L))
        assertEquals("uncovered time after the last chapter", -1, currentChapterIndex(spaced, 45_000L))
    }

    @Test
    fun nowCardNeverClaimsAChapterThePositionIsNotIn() {
        val spaced = listOf(Chapter("A", 10_000L, 20_000L), Chapter("B", 40_000L, 50_000L))
        assertEquals(0, shownChapterIndex(spaced, 5_000L))
        assertEquals(ChapterNowMode.UP_NEXT, chapterNowMode(spaced, 5_000L))
        assertEquals(ChapterNowMode.NOW, chapterNowMode(spaced, 15_000L))
        assertEquals(1, shownChapterIndex(spaced, 30_000L))
        assertEquals(ChapterNowMode.UP_NEXT, chapterNowMode(spaced, 30_000L))
        assertEquals(1, shownChapterIndex(spaced, 55_000L))
        assertEquals(ChapterNowMode.ENDED, chapterNowMode(spaced, 55_000L))
    }

    @Test
    fun segmentsCoverUncoveredTimeSoNoBoundIsLost() {
        val spaced = listOf(Chapter("A", 0L, 10_000L), Chapter("B", 20_000L, 30_000L))
        assertEquals(
            listOf(Triple(0f, 10f / 60, 0), Triple(10f / 60, 20f / 60, -1), Triple(20f / 60, 30f / 60, 1), Triple(30f / 60, 1f, -1)),
            chapterSegments(spaced, 60_000L).map { Triple(it.from, it.to, it.chapter) },
        )
    }

    @Test
    fun normalizationKeepsStoredEndsAndDropsDuplicateEndOfFileAndEmptyStarts() {
        val out = normalizePlaybackChapters(
            listOf(
                Chapter("B", 20_000L, 30_000L),
                Chapter("A", 0L, 10_000L),
                Chapter("A again", 0L, null),
                Chapter("Overlong", 40_000L, 90_000L),
                Chapter("At the end", 60_000L, null),
            ),
            emptyList(),
            60_000L,
        )
        assertEquals(
            listOf(Triple("A", 0L, 10_000L), Triple("B", 20_000L, 30_000L), Triple("Overlong", 40_000L, 60_000L)),
            out.map { Triple(it.title, it.startMs, it.endMs) },
        )
        val open = normalizePlaybackChapters(listOf(Chapter("A", 0L, null), Chapter("B", 50_000L, null)), emptyList(), null)
        assertEquals("the last chapter stays open until the duration is known", listOf(50_000L, null), open.map { it.endMs })
    }

    @Test
    fun watchedNeedsTheFurthestPositionAtTheChapterEnd() {
        assertTrue(isChapterWatched(chapters[0], 30_000L, 600_000L))
        assertFalse(isChapterWatched(chapters[0], 29_500L, 600_000L))
        assertFalse("a chapter in progress is not watched", isChapterWatched(chapters[1], 120_000L, 600_000L))
        assertTrue("the open-ended last chapter ends at the duration", isChapterWatched(chapters[3], 600_000L, 600_000L))
        assertFalse(isChapterWatched(chapters[3], 599_500L, null))
        val tiny = Chapter("Cold open", 0L, 500L)
        assertFalse("a 0.5 s chapter is not watched at position 0", isChapterWatched(tiny, 0L, 60_000L))
    }

    @Test
    fun accountPayloadNeverCarriesTheFurthestPosition() {
        val prog = WatchProgress("k", "youtube:a", 30_000L, 600_000L, 2L, furthestMs = 90_000L)
        assertFalse(prog.accountJson().has("furthestMs"))
        assertEquals(90_000L, prog.json().getLong("furthestMs"))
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

    @Test
    fun vaultLockKeepsWatchedMarksThroughTheSealedFileButNotTheResumePoint() {
        val key = javax.crypto.KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        // Watch through chapter 4 (ends at 540 s), then rewind into chapter 2.
        var p = WatchProgress.next(null, "k", "id", 545_000L, 600_000L, 1L)
        p = WatchProgress.next(p, "k", "id", 60_000L, 600_000L, 2L)
        assertEquals(545_000L, p.furthestMs)
        val sealed = com.peartube.shared.SealedFurthest.seal(mapOf("k" to p.furthestMs), key)
        assertFalse("the key is not readable at rest", String(sealed, Charsets.ISO_8859_1).contains("\"k\""))

        // Lock or restart: the account brings back the resume point only.
        val fromAccount = mapOf("k" to WatchProgress("k", "id", 60_000L, 600_000L, 2L))
        assertFalse(isChapterWatched(chapters[2], fromAccount.getValue("k").furthestMs, 600_000L))
        val reopened = com.peartube.shared.SealedFurthest.open(sealed, key)!!
        val restored = WatchProgress.withFurthest(fromAccount, reopened).getValue("k")
        assertTrue("chapter 3 stays watched", isChapterWatched(chapters[2], restored.furthestMs, 600_000L))
        assertEquals("resume point unchanged", 60_000L, restored.positionMs)

        val other = javax.crypto.KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        assertNull("another key cannot open the file", com.peartube.shared.SealedFurthest.open(sealed, other))
        assertNull("damaged bytes read as nothing", com.peartube.shared.SealedFurthest.open(sealed.copyOf(sealed.size - 1), key))
    }

    @Test
    fun aVaultLockWritesTheWatchedMarksStillQueuedAndAFailedWriteStaysQueued() {
        val disk = mutableListOf<Map<String, Long>>()
        var failWrites = false
        val store = com.peartube.shared.SealedFurthestStore(limit = 2) { map ->
            if (failWrites) false else { disk += map; true }
        }
        store.raise("early", 5_000L)
        assertFalse("nothing reaches disk before the post-unlock load", store.flush())
        assertEquals(mapOf("a" to 10_000L, "early" to 5_000L), store.load(mapOf("a" to 10_000L)))

        // Cross the end of a chapter, seek back, and lock before the timed save.
        store.raise("a", 545_000L)
        store.raise("a", 60_000L)
        failWrites = true
        assertFalse("a failed write reports failure", store.flush())
        assertTrue("nothing written yet", disk.isEmpty())
        failWrites = false
        assertTrue(store.lock())
        assertEquals("the lock writes the highest queued position", mapOf("a" to 545_000L, "early" to 5_000L), disk.last())
        assertFalse(store.loaded)
        assertNull("the lock forgets the map", store.current())

        // Unlock again: the sealed file holds the mark and nothing is left to write.
        store.load(disk.last())
        assertTrue(store.flush())
        assertEquals(1, disk.size)
        // Over the limit, the title raised longest ago goes first.
        store.raise("b", 1_000L)
        assertTrue(store.flush())
        assertEquals(mapOf("a" to 545_000L, "b" to 1_000L), disk.last())

        store.clear()
        assertEquals(emptyMap<String, Long>(), store.current())
    }

    @Test
    fun aSealFailureAtLockKeepsTheMarksSealedUntilTheNextUnlock() {
        val key = javax.crypto.KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val disk = mutableListOf<Map<String, Long>>()
        var failWrites = true
        var keyUsable = true
        val store = com.peartube.shared.SealedFurthestStore(key = { if (keyUsable) key else null }) { map ->
            if (failWrites) false else { disk += map; true }
        }
        store.load(mapOf("a" to 10_000L))
        // Cross the end of a chapter, seek back, and lock while every disk write fails.
        store.raise("a", 545_000L)
        store.raise("a", 60_000L)
        assertFalse("the lock reports the failed write", store.lock())
        assertTrue("nothing reached disk", disk.isEmpty())
        assertNull("no map in plain form while locked", store.current())
        val held = store.heldWhileLocked
        assertTrue("the queued mark is kept while locked", held != null)
        assertFalse("only sealed bytes stay in memory", String(held!!, Charsets.ISO_8859_1).contains("545000"))
        assertEquals(mapOf("a" to 545_000L), com.peartube.shared.SealedFurthest.open(held, key))

        // A second lock with the disk still failing keeps the same marks.
        assertFalse(store.lock())
        // An unlock while the key cannot open them leaves them sealed, and a lock with no key keeps them too.
        keyUsable = false
        assertEquals(mapOf("a" to 10_000L), store.load(mapOf("a" to 10_000L)))
        assertTrue(store.heldWhileLocked != null)
        store.raise("b", 2_000L)
        assertFalse(store.lock())
        assertEquals(mapOf("a" to 545_000L), com.peartube.shared.SealedFurthest.open(store.heldWhileLocked!!, key))
        // Unlock with the key and the disk working again: the mark is back and reaches the sealed file.
        keyUsable = true
        failWrites = false
        assertEquals(mapOf("a" to 545_000L), store.load(mapOf("a" to 10_000L)))
        assertNull(store.heldWhileLocked)
        assertTrue(store.flush())
        assertEquals(mapOf("a" to 545_000L), disk.last())
    }

    @Test
    fun aRaiseDuringASuccessfulLockWriteIsKeptSealedForTheNextUnlock() {
        val key = javax.crypto.KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val disk = mutableListOf<Map<String, Long>>()
        lateinit var store: com.peartube.shared.SealedFurthestStore
        var raisedInFlight = false
        store = com.peartube.shared.SealedFurthestStore(key = { key }) { map ->
            if (!raisedInFlight) {
                raisedInFlight = true
                store.raise("a", 2_000L)
                store.raise("b", 3_000L)
            }
            disk += map
            true
        }
        store.load(mapOf("a" to 100L))
        store.raise("a", 1_000L)

        assertFalse("lock reports that concurrent raises still need a later flush", store.lock())
        assertEquals(mapOf("a" to 1_000L), disk.last())
        assertNull("no map in plain form while locked", store.current())
        val held = store.heldWhileLocked
        assertTrue("concurrent raises stay sealed while locked", held != null)
        assertFalse("only sealed bytes stay in memory", String(held!!, Charsets.ISO_8859_1).contains("2000"))
        assertEquals(mapOf("a" to 2_000L, "b" to 3_000L), com.peartube.shared.SealedFurthest.open(held, key))

        assertEquals(mapOf("a" to 2_000L, "b" to 3_000L), store.load(disk.last()))
        assertNull(store.heldWhileLocked)
        assertTrue(store.flush())
        assertEquals(mapOf("a" to 2_000L, "b" to 3_000L), disk.last())
    }
}
