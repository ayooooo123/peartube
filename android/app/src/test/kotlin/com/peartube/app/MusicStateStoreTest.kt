package com.peartube.app

import android.app.Application
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import kotlin.random.Random

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class MusicStateStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    /**
     * The persistence API, loaded by name: CI proof runs this file against the base revision too,
     * where MusicStateStore and MusicQueue.reconcileWithEntries are missing, and only an assertion
     * failure there proves the regression.
     */
    private object Api {
        private val storeType = runCatching { Class.forName("com.peartube.app.MusicStateStore") }.getOrNull()
        private val queueType = runCatching { Class.forName("com.peartube.app.MusicQueue") }.getOrNull()

        fun save(file: File, state: MusicState) {
            assertNotNull("the queue persists through an atomic store", storeType)
            val store = storeType!!.getConstructor(File::class.java).newInstance(file)
            storeType.getMethod("save", MusicState::class.java).invoke(store, state)
        }

        fun load(file: File): MusicState {
            assertNotNull("the queue persists through an atomic store", storeType)
            val store = storeType!!.getConstructor(File::class.java).newInstance(file)
            return storeType.getMethod("load").invoke(store) as MusicState
        }

        fun reconcile(state: MusicState, entries: List<Entry>, nowMs: Long): MusicState {
            assertNotNull("the queue drops library tracks that are gone", queueType)
            val method = runCatching {
                queueType!!.getMethod(
                    "reconcileWithEntries",
                    MusicState::class.java,
                    List::class.java,
                    Long::class.javaPrimitiveType,
                )
            }.getOrNull()
            assertNotNull("the queue drops library tracks that are gone", method)
            return method!!.invoke(MusicQueue, state, entries, nowMs) as MusicState
        }
    }

    private fun track(n: Int): TrackItem {
        val entry = Entry(
            key = "track-$n",
            id = "mb:bt:s01e0$n",
            title = "John Coltrane · Blue Train",
            size = 10_000_000L * n,
            sha256 = "sha-$n",
            local = true,
            streamUrl = "http://127.0.0.1:8175/blob/$n",
            season = 1,
            episode = n,
            seriesKey = "mb:bt",
            music = MusicMeta(title = "Song $n", artist = "John Coltrane"),
        )
        return TrackItem(
            entry = entry,
            title = "Song $n",
            artist = "John Coltrane",
            album = "Blue Train",
            albumKey = "album:mb:bt",
            hue = 120,
            seed = 1234L,
            trackNo = "0$n",
            disc = 1,
            track = n,
        )
    }

    private fun externalTrack(): TrackItem {
        val entry = Entry(
            key = "ext:ytm:abc12345678",
            id = "ext:ytm:abc12345678",
            title = "Naima",
            size = 0L,
            sha256 = "",
            local = false,
            streamUrl = "https://audio.example/naima.m4a",
            music = MusicMeta(title = "Naima", artist = "John Coltrane"),
        )
        return TrackItem(
            entry = entry,
            title = "Naima",
            artist = "John Coltrane",
            album = "Giant Steps",
            albumKey = "",
            hue = 210,
            seed = 9876L,
            externalStreamSource = "Streaming · YouTube Music",
            externalVideoId = "abc12345678",
        )
    }

    private fun playingState(): MusicState {
        val tracks = listOf(track(1), track(2), track(3))
        val played = MusicQueue.playList(
            state = MusicState(),
            items = tracks,
            startIndex = 1,
            sourceLabel = "Blue Train",
            shuffleOn = false,
            nowMs = 100L,
        ).state
        return played.copy(
            positionMs = 42_500L,
            durationMs = 240_000L,
            repeat = RepeatMode.All,
            playing = true,
            buffering = true,
            updatedAt = 1234L,
        )
    }

    @Test
    fun saveAndReopenRestoresQueueTrackPositionAndModesPaused() {
        val file = File(tmp.root, "music-state.json")
        val saved = MusicQueue.toggleShuffle(playingState(), random = Random(7))
            .copy(updatedAt = 1234L)

        Api.save(file, saved)
        val restored = Api.load(file)

        assertTrue(restored.hasQueue)
        assertEquals(saved.queue.map { it.key }, restored.queue.map { it.key })
        assertEquals(saved.order, restored.order)
        assertEquals(saved.index, restored.index)
        assertEquals(saved.currentTrack?.key, restored.currentTrack?.key)
        assertEquals(42_500L, restored.positionMs)
        assertEquals(240_000L, restored.durationMs)
        assertEquals(RepeatMode.All, restored.repeat)
        assertEquals(saved.shuffle, restored.shuffle)
        assertEquals("Blue Train", restored.sourceLabel)
        assertEquals(1234L, restored.updatedAt)
        assertFalse(restored.playing)
        assertFalse(restored.buffering)
    }

    @Test
    fun missingAndCorruptFilesFallBackToEmptyQueue() {
        val missing = Api.load(File(tmp.root, "missing.json"))
        assertFalse(missing.hasQueue)
        assertEquals(-1, missing.index)

        val corruptFile = File(tmp.root, "corrupt.json").apply { writeText("{not valid json") }
        val corrupt = Api.load(corruptFile)
        assertFalse(corrupt.hasQueue)
        assertEquals(-1, corrupt.index)
        assertTrue(corrupt.queue.isEmpty())

        val emptyFile = File(tmp.root, "empty.json").apply { writeText("") }
        val empty = Api.load(emptyFile)
        assertFalse(empty.hasQueue)
        assertEquals(-1, empty.index)
        assertTrue(empty.queue.isEmpty())
    }

    @Test
    fun explicitStopClearsThePersistedQueue() {
        val file = File(tmp.root, "music-state.json")
        Api.save(file, playingState())

        Api.save(file, MusicQueue.stop(playingState(), nowMs = 999L))
        val restored = Api.load(file)

        assertFalse(restored.hasQueue)
        assertTrue(restored.queue.isEmpty())
        assertTrue(restored.order.isEmpty())
        assertEquals(-1, restored.index)
        assertEquals(0L, restored.positionMs)
        assertTrue(restored.finished)
        assertFalse(restored.playing)
    }

    @Test
    fun deletedLibraryTrackIsSkippedWhileExternalStreamsAndPositionSurvive() {
        val base = playingState()
        val entries = listOf(track(1).entry, track(3).entry)

        val currentDeleted = Api.reconcile(base, entries, nowMs = 500L)
        assertEquals(listOf("track-1", "track-3"), currentDeleted.queue.map { it.key })
        assertEquals(1, currentDeleted.index)
        assertEquals("track-3", currentDeleted.currentTrack?.key)
        assertEquals(0L, currentDeleted.positionMs)
        assertNull(currentDeleted.durationMs)
        assertFalse(currentDeleted.playing)
        assertEquals(500L, currentDeleted.updatedAt)

        val currentKept = Api.reconcile(
            base.copy(index = 0, positionMs = 12_000L, playing = true),
            entries,
            nowMs = 500L,
        )
        assertEquals(listOf("track-1", "track-3"), currentKept.queue.map { it.key })
        assertEquals(0, currentKept.index)
        assertEquals("track-1", currentKept.currentTrack?.key)
        assertEquals(12_000L, currentKept.positionMs)
        assertEquals(240_000L, currentKept.durationMs)
        assertTrue(currentKept.playing)

        val mixedQueue = MusicState(
            queue = listOf(externalTrack(), track(1), track(2)),
            order = listOf(0, 1, 2),
            index = 0,
            sourceLabel = "Mixed",
        )
        val mixed = Api.reconcile(mixedQueue, listOf(track(1).entry), nowMs = 600L)
        assertEquals(listOf("ext:ytm:abc12345678", "track-1"), mixed.queue.map { it.key })
        assertEquals(listOf(0, 1), mixed.order)
        assertEquals("ext:ytm:abc12345678", mixed.currentTrack?.key)

        val allDeleted = Api.reconcile(
            base.copy(queue = listOf(track(2)), order = listOf(0), index = 0, playing = true),
            entries,
            nowMs = 700L,
        )
        assertFalse(allDeleted.hasQueue)
        assertTrue(allDeleted.queue.isEmpty())
        assertTrue(allDeleted.finished)
        assertFalse(allDeleted.playing)
    }

    @Test
    fun controllerRefreshDropsDeletedLibraryTrackFromRestoredQueue() {
        File(tmp.root, "music-state.json").writeText(MusicQueue.toJson(playingState()).toString())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        try {
            val controller = MusicPlayerController(
                context = RuntimeEnvironment.getApplication(),
                scope = scope,
                dataDir = tmp.root,
                resolveStreamUrl = { it },
                onStartingMusic = {},
                onPlaybackActiveChanged = {},
            )

            controller.refreshEntries(listOf(track(1).entry, track(3).entry))

            val cur = controller.state.value
            assertEquals(listOf("track-1", "track-3"), cur.queue.map { it.key })
            assertEquals(1, cur.index)
            assertEquals("track-3", cur.currentTrack?.key)
            assertEquals(0L, cur.positionMs)
            assertFalse(cur.playing)
        } finally {
            scope.cancel()
        }
    }
}
