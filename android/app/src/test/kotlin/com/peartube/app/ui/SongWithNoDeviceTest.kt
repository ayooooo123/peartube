package com.peartube.app.ui

import android.app.Application
import android.net.ConnectivityManager
import android.os.Looper
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import com.peartube.app.AppModel
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.FreshSessionNetwork
import com.peartube.app.GLOBAL_RADIO_SOURCE_LABEL
import com.peartube.app.ListenTab
import com.peartube.app.PeekTarget
import com.peartube.app.RepeatMode
import com.peartube.app.Room
import com.peartube.app.Screen
import com.peartube.app.SearchScope
import com.peartube.app.TrackMenuTarget
import com.peartube.app.toTrackItem
import com.peartube.app.player.ByteSourceCallback
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.IpcByteSource
import com.peartube.shared.MediaOpenRes
import com.peartube.shared.PearTubeIpcCommands
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowNetwork
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.resume
import kotlin.random.Random

/**
 * Moves the app's clock by the real time that passed, times [speed], until [done]. Fails with [why] after [seconds] of
 * real time and 50 turns, so that one slow turn is not taken for an app that hangs.
 */
internal fun awaitOnAppClock(seconds: Long, speed: Long, why: () -> String, done: () -> Boolean) {
    var last = System.nanoTime()
    val end = last + seconds * 1_000_000_000L
    var turns = 0
    while (!done()) {
        Thread.sleep(20)
        val now = System.nanoTime()
        if (now > end && ++turns > 50) fail("timed out: ${why()}")
        // A slow turn does not make a fast clock jump over a limit under test.
        val step = minOf((now - last) * speed, maxOf(now - last, 1_000_000_000L))
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofNanos(step))
        last = now
    }
}

/**
 * Reads the first bytes of [source], an [IpcByteSource]. Its own time limit runs on the real clock. This ends the read
 * with the same error once that limit has passed on the app's clock, which a test can move faster.
 */
internal fun readOnAppClock(source: ByteSourceCallback): Int {
    fun field(name: String) = IpcByteSource::class.java.getDeclaredField(name).apply { isAccessible = true }
    val limit = SystemClock.uptimeMillis() + field("MEDIA_READ_CHUNK_TIMEOUT_MS").getLong(null)
    val job = field("activeJob")
    val done = AtomicBoolean()
    thread(isDaemon = true) {
        while (!done.get() && SystemClock.uptimeMillis() < limit) Thread.sleep(5)
        val timeout = runBlocking {
            try { withTimeout(1) { awaitCancellation() } } catch (e: TimeoutCancellationException) { e }
        }
        while (!done.get()) {
            (job.get(source) as Job?)?.cancel(timeout)
            Thread.sleep(5)
        }
    }
    try {
        return source.readAt(0L, ByteBuffer.allocateDirect(64 * 1024), 64 * 1024)
    } finally {
        done.set(true)
    }
}

/**
 * A library song that no device has right now: what the lists say, what the player offers, and what Shuffle does.
 * The app runs whole; only the engine and the native player are fakes. The engine answers the app's own list and
 * media requests, and the player reads each song's bytes through the app's byte source.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [SongWithNoDeviceTest.Engine::class, SongWithNoDeviceTest.Player::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player.NativePlayer"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SongWithNoDeviceTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var model: AppModel
    private lateinit var activity: ComponentActivity
    private val transportScope = CoroutineScope(Dispatchers.IO)
    private var bridge: EngineBridge? = null

    /** The engine's answers to the app's calls: a status, and the library as the test last set it. */
    @Implements(value = EngineBridge::class, isInAndroidSdk = false)
    class Engine {
        @Implementation
        @Suppress("UNUSED_PARAMETER")
        fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
            calls += method
            if (method == "warm") warmed += params.getString("key")
            if (method == "setPlayerActive") playerActive = params.getBoolean("active")
            return when (method) {
                "status", "start" -> JSONObject()
                "identity" -> JSONObject().put("channel", account ?: throw WorkerException("no account in this test"))
                "openUri" -> JSONObject().put("action", "watch").put("entry", foundById.single())
                // The engine says false for a source that it does not have. The app then searches for the file's id.
                "focusSource" -> JSONObject().put("ok", false)
                "search" -> if (!holdLists) JSONArray(found(params.opt("id") as? String)) else {
                    heldLists += continuation
                    COROUTINE_SUSPENDED
                }
                else -> throw WorkerException("not in this test: $method")
            }
        }

        companion object {
            @Volatile var library: List<JSONObject> = emptyList()

            /** Files that only a search for their id or a watch link finds: the full list does not hold them. */
            @Volatile var foundById: List<JSONObject> = emptyList()
            private fun found(id: String?) =
                if (id == null) library else (library + foundById).filter { it.getString("id") == id }
            val calls = CopyOnWriteArrayList<String>()
            @Volatile var account: String? = null

            /** Whether the app last said that music plays. The phone may sleep when it does not. */
            @Volatile var playerActive = false

            /** While true, a call for the list waits in [heldLists] until the test answers it. */
            @Volatile var holdLists = false
            val heldLists = CopyOnWriteArrayList<Continuation<Any?>>()

            /** The songs that the app asked the engine to load ahead. */
            val warmed = CopyOnWriteArrayList<String>()
        }
    }

    /** Reads the song's first bytes, then plays until [endSong]. A failed read ends it with the player's own text. */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            private val handles = AtomicLong()
            private val states = ConcurrentHashMap<Long, String>()
            private const val LOADING = """{"positionMs":0,"playing":true,"buffering":true,"ended":false,"tracks":[]}"""
            private const val PLAYING = """{"positionMs":3000,"durationMs":200000,"playing":true,"buffering":false,"ended":false,"tracks":[]}"""
            private const val PAUSED = """{"positionMs":3000,"durationMs":200000,"playing":false,"buffering":false,"ended":false,"tracks":[]}"""
            private const val ENDED = """{"positionMs":200000,"durationMs":200000,"playing":false,"buffering":false,"ended":true,"tracks":[]}"""
            private const val FAILED = """{"positionMs":0,"playing":false,"buffering":false,"ended":false,"error":"IPC media read failed","tracks":[]}"""

            fun endSong() = states.replaceAll { _, state -> if (state == PLAYING) ENDED else state }

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @Implementation
            fun openWithSource(size: Long, hint: String?, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, source: ByteSourceCallback): Long {
                val handle = handles.incrementAndGet()
                states[handle] = LOADING
                thread(isDaemon = true) {
                    val read = readOnAppClock(source)
                    states.replace(handle, if (read > 0) PLAYING else FAILED)
                }
                return handle
            }
            @JvmStatic @Implementation fun close(handle: Long) { states.remove(handle) }
            @JvmStatic @Implementation fun play(handle: Long) {}
            @JvmStatic @Implementation fun pause(handle: Long) { states.replace(handle, PLAYING, PAUSED) }
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun state(handle: Long): String = states[handle] ?: LOADING
        }
    }

    /** The songs that some device sends, by key; a read of any other song is never answered. */
    private val holders: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /** The songs whose bytes the player asked for, in order. */
    private val opened = CopyOnWriteArrayList<String>()

    private val media = object : EngineTransport {
        val client = CompletableDeferred<(ByteArray) -> Unit>()
        override val supportsBinaryRpc: Boolean = true
        override suspend fun sendBytes(data: ByteArray) {
            val dec = CompactDecoder(data, 4, data.size)
            if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
            val id = dec.uint()
            val enc = CompactEncoder(256)
            when (dec.uint()) {
                PearTubeIpcCommands.MEDIA_OPEN -> {
                    val request = String(data, Charsets.ISO_8859_1)
                    opened += (Engine.library + Engine.foundById).map { it.getString("key") }.first { it in request }
                    enc.uint(BareRpcWire.TYPE_RESPONSE)
                    enc.uint(id)
                    enc.bool(false)
                    enc.uint(0L)
                    enc.buffer(MediaOpenRes(7L, 1_000_000L, true, "audio/flac", "flac", "a.flac").encode())
                }
                PearTubeIpcCommands.MEDIA_READ -> {
                    if (opened.last() !in holders) return
                    enc.uint(BareRpcWire.TYPE_STREAM)
                    enc.uint(id)
                    enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
                    enc.buffer(ByteArray(100))
                }
                else -> return
            }
            client.await()(BareRpcWire.frame(enc.toByteArray()))
        }
        override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
            client.complete(onBytes)
            CompletableDeferred<Unit>().await()
        }
    }

    @After fun dispose() {
        bridge?.let(ActiveEngineBridge::clearIf)
        transportScope.cancel()
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
        FreshSessionNetwork.connectionFactoryForTesting = null
        Engine.library = emptyList()
        Engine.foundById = emptyList()
        Engine.calls.clear()
        Engine.warmed.clear()
        Engine.account = null
        Engine.holdLists = false
        Engine.heldLists.clear()
    }

    // What the engine can say about a song that is not saved here. A lookup that found nobody began just now.
    private fun notLookedUp(n: Int, album: String = "A") = song(n, album, open = false, swarm = "idle", seeders = 0)
    private fun lookupRuns(n: Int) = song(n, "A", open = true, swarm = "discovering", seeders = 0)
    private fun lookupFailed(n: Int) = song(n, "A", open = true, swarm = "idle", seeders = 0)
    private fun nobodyHasIt(n: Int, album: String = "A") =
        song(n, album, open = true, swarm = "settled", seeders = 0).put("lookedUpAt", System.currentTimeMillis())
    private fun devicesHaveIt(n: Int, seeders: Int) = song(n, "A", open = true, swarm = "settled", seeders = seeders)
    /** As an engine that does not say when it looked: its lookup may be from before the network changed. */
    private fun nobodyHasItUntimed(n: Int) = devicesHaveIt(n, seeders = 0)
    private fun saved(n: Int) = notLookedUp(n).put("local", true).put("cachedBytes", 1_000_000L).put("playable", true)

    private fun song(n: Int, album: String, open: Boolean, swarm: String, seeders: Int) = JSONObject()
        .put("key", "$album-$n").put("id", "mb:$album:s01e0$n").put("title", "Artist $album · Album $album")
        .put("size", 1_000_000L).put("sha256", "sha-$album-$n").put("local", false).put("cachedBytes", 0L)
        .put("streamUrl", "").put("source", "source").put("sourceKind", "channel").put("season", 1).put("episode", n)
        .put("music", JSONObject().put("title", "Song $n").put("artist", "Artist $album"))
        .put("open", open).put("swarmState", swarm).put("seeders", seeders).put("playable", seeders > 0)

    private fun listsRead() = Engine.calls.count { it == "search" }

    /** The engine reports a change, and the app asks for its list again. */
    private fun library(vararg songs: JSONObject) {
        Engine.library = songs.toList()
        val before = listsRead()
        engineEvent("update", JSONObject())
        await("the app reads the list again") { listsRead() > before }
        pass(600)
    }

    private fun engineEvent(name: String, message: JSONObject) {
        model.worker.javaClass.getDeclaredMethod("dispatchEvent", String::class.java, JSONObject::class.java)
            .apply { isAccessible = true }.invoke(model.worker, name, message)
    }

    private fun start(vararg songs: JSONObject) {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        model = AppModel(activity.application)
        bridge = EngineBridge(transport = media, onEvent = { _, _ -> }).also { b ->
            transportScope.launch { b.read() }
            ActiveEngineBridge.set(b)
        }
        val host = PlayerHost(activity)
        activity.setContent { App(model, host) }
        model.openMusicLibrary(ListenTab.Tracks)
        pass(20)
        for (song in songs) if (song.has("lookedUpAt")) song.put("lookedUpAt", System.currentTimeMillis())
        library(*songs)
    }

    /**
     * The phone has no internet: each web request fails at its connection, once [answer] is counted down.
     * An error from [ExternalDiscoveryApi.clearnetRequestHook] would skip the app's own handling of a failed request.
     */
    private fun goOffline(answer: CountDownLatch = CountDownLatch(0)) {
        FreshSessionNetwork.connectionFactoryForTesting = { _, _ ->
            answer.await(20, TimeUnit.SECONDS)
            throw IOException("no network in this test")
        }
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private fun await(what: String, seconds: Long = 5, speed: Long = 1, done: () -> Boolean) {
        awaitOnAppClock(seconds, speed, { "$what; player: ${model.musicState.value.let { "${it.currentTrack?.key} ${it.error}" }}" }, done)
        rule.waitForIdle()
    }

    /** Lets [ms] pass on the app's clock. */
    private fun pass(ms: Long, speed: Long = 1) {
        val end = SystemClock.uptimeMillis() + ms
        await("$ms ms pass", speed = speed) { SystemClock.uptimeMillis() >= end }
    }

    private fun exists(matcher: SemanticsMatcher) = rule.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()
    private fun row(n: Int, pear: String) = hasText("Song $n") and hasContentDescription(pear)
    private fun press(what: String, matcher: SemanticsMatcher) {
        assertTrue("there is $what to press", exists(matcher))
        rule.onAllNodes(matcher).onFirst().performClick()
        rule.waitForIdle()
    }
    private fun titles() = model.catalog.value.allTracks.map { it.name }

    private fun tapSong(n: Int) = press("Song $n", hasText("Song $n") and hasClickAction())
    private fun playing(key: String) = model.musicState.value.let { it.currentTrack?.key == key && it.positionMs > 0L }

    /** Taps Song 1 and waits for the player to say that nobody sent it. The engine's lookup runs meanwhile. */
    private fun failSong1() {
        tapSong(1)
        await("the player asks for the song") { opened.isNotEmpty() }
        // The app must also read the engine's list before the 20 s are over: 4 s are left for that.
        await("the song fails", seconds = 40, speed = 5) { model.musicState.value.error != null }
    }

    private val noneHere = "No device has these songs right now"
    private val noneLeft = "No device has the songs left in this queue right now"
    private val nobodyAnswered = "Not on this phone, and no device that has it answered"
    private val noDevice = "No device has it right now."
    private val checking = "Still checking who has a copy."

    @Test fun eachRowSaysWhatIsKnownAboutItsSong() {
        start(saved(1), devicesHaveIt(2, seeders = 2), lookupRuns(3), nobodyHasIt(4), notLookedUp(5))
        fun assertRows(where: String) {
            assertTrue("$where: a saved song is here", exists(row(1, "On this phone.")))
            assertTrue("$where: a song with devices counts them", exists(row(2, "Ripe. 2 copies to play from.")))
            assertTrue("$where: a running lookup reads as one", exists(row(3, checking)))
            assertTrue("$where: a song that nobody has says so", exists(row(4, noDevice)))
            // The album page has a tall head, so its last song is below the screen.
            rule.onAllNodes(hasScrollToNodeAction() and hasAnyDescendant(hasText("Song 4"))).onLast()
                .performScrollToNode(hasText("Song 5"))
            val unknown = hasText("Song 5") and hasText("Not on this phone", substring = true)
            assertTrue("$where: a song nobody looked up only says where it is not", exists(unknown))
            assertFalse("$where: and does not claim that nobody has it", exists(row(5, noDevice)))
            assertFalse("$where: no row promises a stream", exists(hasText("Streams over swarm", substring = true)))
        }
        assertRows("Tracks")
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()
        assertRows("the album page")
    }

    @Test fun tracksCountsOnlyTheSongsThatNobodyHas() {
        start(saved(1), nobodyHasIt(2), nobodyHasIt(3), notLookedUp(4), lookupRuns(5))
        assertTrue("two songs were looked up and not found", exists(hasText("2 with no device right now")))
        library(saved(1), devicesHaveIt(2, 1), devicesHaveIt(3, 1), notLookedUp(4), lookupRuns(5))
        assertFalse("no such song is left", exists(hasText("with no device right now", substring = true)))
    }

    @Test fun aLookupWithoutATimeMarksAndCountsNoSong() {
        start(nobodyHasItUntimed(1), nobodyHasItUntimed(2), notLookedUp(3))
        assertEquals("every song is listed", listOf("Song 1", "Song 2", "Song 3"), titles())
        val marked = (1..3).filter { exists(row(it, noDevice)) }
        val counted = exists(hasText("with no device right now", substring = true))
        assertEquals("no song is marked or counted", emptyList<Int>() to false, marked to counted)
    }

    @Test fun shufflePlaysSongsWhoseLookupHasNoTime() {
        holders += listOf("A-1", "A-2")
        start(nobodyHasItUntimed(1), nobodyHasItUntimed(2))
        press("Shuffle all", hasTestTag("library.shuffleAll"))
        assertFalse("Shuffle does not say that nobody has them", model.notice.value == noneHere)
        await("a song plays") { opened.size == 1 && playing(opened.single()) }
        Player.endSong()
        await("the other one follows") { opened.size == 2 && playing(opened.last()) }
        assertEquals(setOf("A-1", "A-2"), opened.toSet())
    }

    @Test fun aLookupWithoutATimeIsNotTheReasonOfAFailure() {
        holders += "A-1"
        // A list keeps a queued song that it does not hold when it holds nothing of the song's source.
        start(notLookedUp(1), notLookedUp(2).put("source", "elsewhere"))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(notLookedUp(1))
        Engine.foundById = listOf(nobodyHasItUntimed(2).put("source", "elsewhere").put("key", "copy-2"))
        model.music.next()
        await("the player asks for the file under its other key") { opened.last() == "copy-2" }
        await("the song fails", seconds = 40, speed = 5) { model.musicState.value.error != null }
        assertEquals("the reason names no device", "Could not read this song in time", model.musicState.value.error)
    }

    @Test fun aSongFromALinkWhoseLookupHasNoTimePlaysAgain() {
        holders += "A-2"
        start(notLookedUp(1))
        Engine.foundById = listOf(nobodyHasItUntimed(2).put("source", "elsewhere"))
        model.openUriOrKey("peartube://watch/song-2")
        await("the song from the link plays") { playing("A-2") }
        while (model.musicState.value.repeat != RepeatMode.All) model.music.cycleRepeat()
        model.music.next()
        val said = listOf(model.notice.value, model.musicState.value.error)
        assertFalse("Next does not say that nobody has the song", noneLeft in said)
        await("the song plays again") { opened == listOf("A-2", "A-2") && playing("A-2") }
    }

    @Test fun aSongThatNobodyHasKeepsItsPlaceInTheLibrary() {
        fun others() = arrayOf(saved(1), notLookedUp(3))
        val listed = listOf("Song 1", "Song 2", "Song 3", "Song 4")
        start(*others(), notLookedUp(2), notLookedUp(4, album = "B"))
        assertEquals(listed, titles())
        for (round in 1..2) {
            library(*others(), nobodyHasIt(2), nobodyHasIt(4, album = "B"))
            assertEquals("round $round, the lookup found nobody", listed, titles())
            // The engine forgets all but its last few lookups.
            library(*others(), notLookedUp(2), notLookedUp(4, album = "B"))
            assertEquals("round $round, the engine forgot the lookup", listed, titles())
            assertTrue("round $round, the mark stays", exists(row(2, noDevice)))
        }
        press("Albums", hasText("Albums") and hasClickAction())
        assertTrue("an album of only such songs is listed and says so", exists(hasText("Album B") and hasContentDescription(noDevice)))
        library(*others(), nobodyHasIt(4, album = "B").put("locked", true))
        assertEquals("removed and locked songs leave as before", listOf("Song 1", "Song 3"), titles())
    }

    @Test fun aFailedSongKeepsItsMarkUntilADeviceAnswers() {
        start(notLookedUp(1), notLookedUp(2))
        val old = nobodyHasIt(1)
        Engine.library = listOf(old, notLookedUp(2))
        failSong1()
        pass(600)
        assertEquals(nobodyAnswered, model.musicState.value.error)
        assertTrue("the list marks the song without being asked", exists(row(1, noDevice)))
        library(notLookedUp(1), notLookedUp(2))
        assertTrue("the mark outlives the engine's memory", exists(row(1, noDevice)))

        // A device came back, but the engine has not looked again: only a tap finds out.
        holders += "A-1"
        Engine.library = listOf(notLookedUp(1).put("cachedBytes", 100_000L), notLookedUp(2))
        tapSong(1)
        await("a marked song opens on a tap") { opened.size == 2 }
        await("and plays") { playing("A-1") }
        pass(600)
        assertFalse("the device that answered ends the mark", exists(row(1, noDevice)))
        library(old.put("cachedBytes", 100_000L), notLookedUp(2))
        assertFalse("a lookup from before it answered does not count", exists(row(1, noDevice)))
        library(nobodyHasIt(1).put("cachedBytes", 100_000L), notLookedUp(2))
        assertTrue("a later one does", exists(row(1, noDevice)))
    }

    @Test fun aTimeoutAloneBlamesNoDevice() {
        start(notLookedUp(1))
        failSong1()
        pass(600)
        assertEquals("Could not read this song in time", model.musicState.value.error)
        assertFalse("a slow read makes no mark", exists(row(1, noDevice)))
        library(nobodyHasIt(1))
        assertEquals("the finished lookup gives the reason", nobodyAnswered, model.musicState.value.error)
        assertTrue(exists(row(1, noDevice)))
    }

    @Test fun aSongThatIsPartlyHereLosesItsMarkOnlyWhenBytesArrive() {
        holders += "A-1"
        start(nobodyHasIt(1).put("cachedBytes", 400_000L))
        assertTrue(exists(row(1, noDevice)))
        tapSong(1)
        val before = listsRead()
        await("the part that is here plays") { playing("A-1") }
        // The app asks for the list when the song starts and every 5 s.
        await("the app reads the list again", seconds = 10, speed = 4) { listsRead() >= before + 2 }
        pass(1_000)
        assertTrue("playing it proves nothing", exists(row(1, noDevice)))
        Engine.library = listOf(nobodyHasIt(1).put("cachedBytes", 500_000L))
        await("new bytes end the mark", speed = 4) { !exists(row(1, noDevice)) }
    }

    @Test fun aDeviceThatShowsUpEndsTheMark() {
        start(nobodyHasIt(1))
        assertTrue(exists(row(1, noDevice)))
        library(devicesHaveIt(1, seeders = 1))
        assertTrue("the row counts the device", exists(row(1, "Ripe. 1 copy to play from.")))
        library(notLookedUp(1))
        assertFalse("the old mark does not come back", exists(row(1, noDevice)))
    }

    @Test fun anotherNetworkEndsTheMarkUntilANewLookup() {
        val old = nobodyHasIt(1)
        start(old)
        assertTrue(exists(row(1, noDevice)))
        val network = shadowOf(activity.getSystemService(ConnectivityManager::class.java))
        assertTrue("the app watches the network", network.networkCallbacks.isNotEmpty())
        network.networkCallbacks.forEach { it.onAvailable(ShadowNetwork.newInstance(9)) }
        pass(600)
        assertFalse("another network may reach the song", exists(row(1, noDevice)))
        library(old)
        assertFalse("the verdict from the old network does not count", exists(row(1, noDevice)))
        library(lookupRuns(1))
        library(old)
        assertFalse("also when it is reported again after a new lookup began", exists(row(1, noDevice)))
        library(nobodyHasIt(1))
        assertTrue("a new lookup does", exists(row(1, noDevice)))
    }

    @Test fun anotherAccountEndsTheMarkUntilANewLookup() {
        Engine.account = "one"
        start(notLookedUp(1))
        val old = nobodyHasIt(1)
        library(old)
        assertTrue(exists(row(1, noDevice)))
        library(old)
        assertTrue("the same account keeps it", exists(row(1, noDevice)))
        Engine.account = "two"
        library(old)
        assertFalse("the old account's lookup does not count", exists(row(1, noDevice)))
        library(old)
        assertFalse("also when it is reported again", exists(row(1, noDevice)))
        library(nobodyHasIt(1))
        assertTrue("a new lookup does", exists(row(1, noDevice)))
    }

    @Test fun aVaultLockEndsTheMarkUntilANewLookup() {
        fun vault(locked: Boolean) {
            engineEvent("vault", JSONObject().put("vault", JSONObject().put("configured", true).put("locked", locked)))
            await("the vault is ${if (locked) "locked" else "open"}") { model.vaultStatus.value.let { it.configured && it.locked == locked } }
            pass(600)
        }
        start(notLookedUp(1))
        vault(locked = false)
        val old = nobodyHasIt(1)
        library(old)
        assertTrue(exists(row(1, noDevice)))
        vault(locked = true)
        vault(locked = false)
        model.openMusicLibrary(ListenTab.Tracks)
        library(old)
        assertTrue("the song is listed again", exists(hasText("Song 1") and hasClickAction()))
        assertFalse("a lookup from before the lock does not count", exists(row(1, noDevice)))
        library(nobodyHasIt(1))
        assertTrue("a new lookup does", exists(row(1, noDevice)))
    }

    @Test fun aListFromBeforeAVaultLockThatComesLateIsDropped() {
        start(notLookedUp(1))
        Engine.holdLists = true
        engineEvent("update", JSONObject())
        await("the app asks for the list") { Engine.heldLists.size == 1 }
        engineEvent("vault", JSONObject().put("vault", JSONObject().put("configured", true).put("locked", true)))
        await("the vault is locked") { model.vaultStatus.value.locked }
        Engine.heldLists[0].resume(JSONArray(listOf(notLookedUp(1), notLookedUp(9))))
        await("the app asks again") { Engine.heldLists.size == 2 }
        assertFalse("the late list is not shown", "Song 9" in titles())
        Engine.holdLists = false
        Engine.heldLists[1].resume(JSONArray(listOf(notLookedUp(1), notLookedUp(2))))
        await("the new list is shown") { "Song 2" in titles() }
    }

    @Test fun offlineIsNotTheSameAsNobodyHasIt() {
        start(notLookedUp(1))
        shadowOf(activity.getSystemService(ConnectivityManager::class.java)).setActiveNetworkInfo(null)
        Engine.library = listOf(lookupFailed(1))
        failSong1()
        assertEquals("You are offline. Could not check which device has this song", model.musicState.value.error)
        library(lookupFailed(1))
        assertTrue("the song stays", exists(hasText("Song 1") and hasClickAction()))
        assertFalse("and has no mark", exists(row(1, noDevice)))
        library(nobodyHasIt(1))
        assertFalse("a result from before the phone went offline does not count", exists(row(1, noDevice)))
    }

    @Test fun theErrorOffersASearchForAnotherCopyThatOnlySearches() {
        start(notLookedUp(1), notLookedUp(2))
        Engine.library = listOf(nobodyHasIt(1), notLookedUp(2))
        failSong1()
        model.openMusicPlayer()
        rule.waitForIdle()
        val opens = opened.size
        Engine.calls.clear()
        press("Find another copy", hasText("Find another copy") and hasClickAction())
        assertEquals(Room.Search, model.currentRoom.value)
        assertEquals(SearchScope.Music, model.searchScope.value)
        assertEquals("Artist A Song 1", model.query.value)
        assertFalse("the player makes room for the search", model.showMusicPlayer.value)
        pass(1_000)
        assertEquals("nothing plays by itself", opens, opened.size)
        val writes = listOf("acquire", "pin", "save", "import", "add", "publish", "remove", "unpin", "delete", "clear")
        assertEquals("nothing is saved or deleted by itself", emptyList<String>(), Engine.calls.filter { c -> writes.any { c.startsWith(it, ignoreCase = true) } })
    }

    @Test fun theNextSongIsOneThatADeviceMayHave() {
        holders += listOf("A-1", "A-3")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), notLookedUp(3))
        Player.endSong()
        await("another song starts") { opened.size == 2 }
        assertEquals("Song 2 is passed over, and Song 3, which nobody looked up, is tried", listOf("A-1", "A-3"), opened)
        await("Song 3 plays") { playing("A-3") }
    }

    @Test fun nextPassesOverASongThatNobodyHas() {
        holders += listOf("A-1", "A-3")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), notLookedUp(3))
        model.music.next()
        await("Song 3 plays") { playing("A-3") }
        assertEquals(listOf("A-1", "A-3"), opened)
    }

    @Test fun nextLeavesTheSongPlayingWhenNobodyHasTheRest() {
        holders += "A-1"
        start(notLookedUp(1), notLookedUp(2))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2))
        // Autoplay looks for other songs first, and finds none.
        goOffline()
        for ((autoplay, repeat) in listOf(true to RepeatMode.Off, true to RepeatMode.One, false to RepeatMode.Off)) {
            if (model.musicState.value.autoplay != autoplay) model.music.toggleAutoplay()
            while (model.musicState.value.repeat != repeat) model.music.cycleRepeat()
            model.notice.value = null
            model.music.next()
            await("autoplay $autoplay, repeat $repeat: the app says why") { model.notice.value == noneLeft }
            assertTrue("autoplay $autoplay, repeat $repeat: the song plays on", playing("A-1") && model.musicState.value.playing)
            assertEquals(null, model.musicState.value.error)
            assertEquals(listOf("A-1"), opened)
        }
    }

    @Test fun theMessageThatNothingIsLeftEndsWhenADeviceShowsUp() {
        holders += "A-1"
        start(notLookedUp(1), notLookedUp(2))
        if (model.musicState.value.autoplay) model.music.toggleAutoplay()
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2))
        model.music.next()
        assertEquals(noneLeft, model.notice.value)
        library(devicesHaveIt(1, 1), devicesHaveIt(2, 1))
        assertEquals("the message goes", null, model.notice.value)

        library(devicesHaveIt(1, 1), nobodyHasIt(2))
        Player.endSong()
        await("the queue stops") { model.musicState.value.error == noneLeft }
        library(devicesHaveIt(1, 1), devicesHaveIt(2, 1))
        assertEquals("the reason goes", null, model.musicState.value.error)
    }

    @Test fun previousPassesOverASongThatNobodyHas() {
        holders += listOf("A-1", "A-3")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        tapSong(3)
        await("Song 3 plays") { playing("A-3") }
        library(notLookedUp(1), nobodyHasIt(2), devicesHaveIt(3, 1))
        model.music.previous()
        await("Song 1 plays") { playing("A-1") }
        assertEquals(listOf("A-3", "A-1"), opened)
    }

    @Test fun removingTheCurrentSongPassesOverASongThatNobodyHas() {
        holders += listOf("A-1", "A-3")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), notLookedUp(3))
        model.music.removeFromQueue(0)
        await("Song 3 plays") { playing("A-3") }
        assertEquals(listOf("A-1", "A-3"), opened)
    }

    @Test fun playOnAListPassesOverSongsThatNobodyHasAndATapDoesNot() {
        holders += "A-2"
        start(notLookedUp(1), notLookedUp(2))
        // A screen can hold the songs as they were when it opened.
        val songs = model.catalog.value.allTracks.map { it.toTrackItem() }
        library(nobodyHasIt(1), notLookedUp(2))
        val starts = listOf<Pair<String, () -> Unit>>(
            "Play in the preview" to {
                model.openPeek(PeekTarget.LibraryAlbum(model.catalog.value.albums.single()))
                pass(600)
                press("Play Now", hasText("Play Now") and hasClickAction())
            },
            "the saved library in order" to { model.playSavedLibraryMusic(shuffle = false) },
            "a list from before the lookup" to { model.music.playTrackList(songs, -1, "Album A", shuffleOn = false) },
        )
        for ((name, start) in starts) {
            val before = opened.size
            start()
            await("$name opens a song") { opened.size > before }
            assertEquals(name, listOf("A-2"), opened.drop(before))
            await("$name plays") { playing("A-2") }
        }
        model.music.playTrackList(songs, 0, "Album A", shuffleOn = false)
        await("a tap tries its song") { opened.last() == "A-1" }
    }

    // The engine lists a file once. When it prefers the copy of another channel, the file's key changes.
    @Test fun aListFromBeforeAFileGotAnotherKeyPlaysTheFile() {
        holders += "B-2"
        start(notLookedUp(1), notLookedUp(2))
        val songs = model.catalog.value.allTracks.map { it.toTrackItem() }.sortedBy { it.key }
        library(notLookedUp(1), notLookedUp(2).put("key", "B-2"))
        model.music.playTrackList(songs.drop(1), -1, "Album A", shuffleOn = false)
        await("the file plays under its new key") { playing("B-2") }
        assertEquals(listOf("B-2"), opened)
    }

    /** Song [n] on another release of Album A: another title and another file, shown in one row with the first. */
    private fun otherRelease(n: Int) =
        notLookedUp(n).put("key", "R-$n").put("id", "mb:R:s01e0$n").put("sha256", "sha-R-$n")

    @Test fun thePreviewPlaysTheReleaseThatADeviceMayHave() {
        holders += "R-1"
        start(notLookedUp(1), otherRelease(1))
        fun pressInThePreview(name: String) {
            library(devicesHaveIt(1, 1), otherRelease(1))
            val album = model.catalog.value.albums.single()
            assertEquals("one row, which is the first release", listOf("A-1"), album.items.map { it.entry.key })
            model.openPeek(PeekTarget.LibraryAlbum(album))
            pass(600)
            library(nobodyHasIt(1), otherRelease(1))
            press(name, hasText(name) and hasClickAction())
        }
        for ((idx, name) in listOf("Play Now", "Shuffle").withIndex()) {
            pressInThePreview(name)
            pass(600)
            assertEquals("$name opens the other release", List(idx + 1) { "R-1" }, opened)
        }
        pressInThePreview("Play Next")
        assertEquals("Playing Album A next", model.notice.value)
        assertEquals("R-1", model.musicState.value.queue.last().key)
    }

    /** Loads the linked Material sheet strings without packaging the native worklet assets. */
    private fun loadSheetStrings() {
        val resources = File("build/intermediates/linked_resources_binary_format/debug/processDebugResources")
            .listFiles()!!.single { it.extension == "ap_" }
        activity.assets.javaClass.getMethod("addAssetPath", String::class.java).invoke(activity.assets, resources.absolutePath)
    }

    @Test fun theSongMenuQueuesTheReleaseThatADeviceMayHave() {
        holders += "B-3"
        start(notLookedUp(1), otherRelease(1), notLookedUp(3, album = "B"))
        loadSheetStrings()
        val row = model.catalog.value.allTracks.single { it.entry.key == "A-1" }.toTrackItem()
        tapSong(3)
        await("Song 3 plays") { playing("B-3") }
        for (name in listOf("Play Next", "Add to Queue")) {
            library(devicesHaveIt(1, 1), otherRelease(1), notLookedUp(3, album = "B"))
            model.openTrackMenu(TrackMenuTarget(title = row.title, artist = row.artist, inLibrary = true, isExternal = false, localTrack = row))
            pass(600)
            library(nobodyHasIt(1), otherRelease(1), notLookedUp(3, album = "B"))
            press(name, hasText(name) and hasClickAction())
            assertEquals(name, "R-1", model.musicState.value.queue.last().key)
        }
    }

    // The list joins songs of one album, number and name in one row, also when their artists differ.
    @Test fun theSongMenuAndThePreviewDoNotTakeAnotherArtistsSong() {
        holders += "B-3"
        fun release(vararg songs: JSONObject) = songs.onEach { it.put("seriesKey", "R") }
        val other = release(otherRelease(1), otherRelease(2), otherRelease(4))
        other[0].put("music", JSONObject().put("title", "Song 1").put("artist", "Artist X"))
        // Of two copies in one row, the larger one is listed.
        fun listed(song: JSONObject) = song.put("size", 2_000_000L)
        val song3 = notLookedUp(3, album = "B")
        start(listed(notLookedUp(1)), *other, song3)
        loadSheetStrings()
        tapSong(3)
        await("Song 3 plays") { playing("B-3") }
        fun pressPlayNext(open: () -> Unit) {
            library(listed(devicesHaveIt(1, 1)), *other, song3)
            open()
            pass(600)
            library(listed(nobodyHasIt(1)), *other, song3)
            assertEquals("the other song has the row", "Artist X", model.catalog.value.allTracks.single { it.name == "Song 1" }.artist)
            press("Play Next", hasText("Play Next") and hasClickAction())
            pass(600)
        }
        fun queued(n: Int) = model.musicState.value.queue.takeLast(n).map { it.key }

        pressPlayNext {
            val row = model.catalog.value.allTracks.single { it.entry.key == "A-1" }.toTrackItem()
            model.openTrackMenu(TrackMenuTarget(title = row.title, artist = row.artist, inLibrary = true, isExternal = false, localTrack = row))
        }
        assertEquals("the menu queues the song it shows", listOf("B-3", "A-1"), queued(2))
        pressPlayNext {
            model.openPeek(PeekTarget.LibraryAlbum(model.catalog.value.albums.single { it.album == "Album A" }))
        }
        assertEquals("so does the album preview", listOf("A-1", "R-2", "R-4"), queued(3))
    }

    /**
     * Opens Song 1's menu, and then the album preview, while the list is [before]. Then the list becomes [after], where
     * release R has the row, and Play Next must queue the song that was opened.
     */
    private fun assertTheOpenedSongIsQueued(before: () -> JSONObject, after: () -> Array<JSONObject>) {
        val song3 = notLookedUp(3, album = "B")
        library(before(), song3)
        val row = model.catalog.value.allTracks.single { it.entry.key == "A-1" }.toTrackItem()
        val album = model.catalog.value.albums.single { it.matches("A-1") }
        val menu = TrackMenuTarget(title = row.title, artist = row.artist, inLibrary = true, isExternal = false, localTrack = row)
        val opens = listOf(
            "the menu" to { model.openTrackMenu(menu) },
            "the preview" to { model.openPeek(PeekTarget.LibraryAlbum(album)) },
        )
        for ((name, open) in opens) {
            library(before(), song3)
            open()
            pass(600)
            library(*after(), song3)
            val rows = model.catalog.value.albums.filter { it.matches("A-1") }.flatMap { it.items }
            assertEquals("release R has the row of Song 1", listOf("R-1"), rows.map { it.entry.key })
            val size = model.musicState.value.queue.size
            press("Play Next", hasText("Play Next") and hasClickAction())
            pass(600)
            assertEquals("$name queues the song it shows", listOf("A-1"), model.musicState.value.queue.drop(size).map { it.key })
        }
    }

    private fun playSong3() {
        holders += "B-3"
        start(notLookedUp(3, album = "B"))
        loadSheetStrings()
        tapSong(3)
        await("Song 3 plays") { playing("B-3") }
        // Autoplay would add songs of its own to the queue.
        if (model.musicState.value.autoplay) model.music.toggleAutoplay()
    }

    @Test fun anOpenedSongThatADeviceMayHaveStaysWhenALargerFileTakesItsRow() {
        playSong3()
        assertTheOpenedSongIsQueued({ devicesHaveIt(1, 1) }) {
            arrayOf(devicesHaveIt(1, 1), otherRelease(1).put("size", 2_000_000L))
        }
    }

    // A name of signs only has no letters to compare, so two such songs can be different ones.
    @Test fun aSongWhoseNameOrArtistHasNoLettersIsNotSwapped() {
        playSong3()
        for (field in listOf("title", "artist")) {
            fun named(song: JSONObject, name: String) = song.apply { getJSONObject("music").put(field, name) }
            assertTheOpenedSongIsQueued({ named(devicesHaveIt(1, 1), "↑") }) {
                arrayOf(named(nobodyHasIt(1), "↑"), named(otherRelease(1), "↓"))
            }
        }
    }

    private fun openPreview(name: String) {
        val albums = model.catalog.value.albums
        assertTrue("$name is listed: ${albums.map { it.album }}", albums.any { it.album == name })
        model.openPeek(PeekTarget.LibraryAlbum(albums.single { it.album == name }))
    }

    @Test fun thePreviewSaysWhatIsKnownNow() {
        start(nobodyHasIt(1))
        openPreview("Album A")
        pass(600)
        val nobody = hasText("1 track · No device has it right now")
        val notHere = hasText("1 track · Not on this phone")
        assertTrue("no device has the album", exists(nobody))
        library(devicesHaveIt(1, 1))
        assertTrue("a device answered", exists(notHere) && !exists(nobody))
        library(nobodyHasIt(1))
        assertTrue("the device left", exists(nobody) && !exists(notHere))
    }

    @Test fun thePreviewSpeaksOfTheSongsThatItPlays() {
        start(devicesHaveIt(1, 1))
        model.openPeek(PeekTarget.LibraryAlbum(model.catalog.value.albums.single()))
        pass(600)
        fun savedRelease() = otherRelease(1).put("local", true).put("cachedBytes", 1_000_000L).put("playable", true)
        library(devicesHaveIt(1, 1), savedRelease(), notLookedUp(2))
        assertEquals("the album has another song now", 2, model.catalog.value.albums.single().items.size)
        assertTrue("Play opens the song that is not here", exists(hasText("1 track · Not on this phone")))
        library(nobodyHasIt(1), savedRelease(), notLookedUp(2))
        assertTrue("Play opens the saved release", exists(hasText("1 track · Saved on device")))
    }

    /**
     * Song 1 plays, no device has Song 2, and autoplay looks for songs. At the count down the web search fails,
     * and autoplay turns to the library: it finds Song 3 there, or nothing.
     */
    private fun startAutoplaySearch(finds: Boolean): CountDownLatch {
        holders += listOf("A-1", "B-3")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3, album = "B"))
        if (model.musicState.value.autoplay) model.music.toggleAutoplay()
        val songs = model.catalog.value.allTracks.map { it.toTrackItem() }.sortedBy { it.key }
        model.music.playTrackList(songs.take(2), 0, "Album A", shuffleOn = false)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), if (finds) notLookedUp(3, album = "B") else nobodyHasIt(3, album = "B"))
        val answer = CountDownLatch(1)
        goOffline(answer)
        model.music.toggleAutoplay()
        return answer
    }

    /** Only after the [presses] does autoplay find Song 3, or nothing. */
    private fun whileAutoplayLooksForSongs(vararg presses: () -> Unit, finds: Boolean = true) {
        val answer = startAutoplaySearch(finds)
        presses.forEach { it() }
        assertTrue("autoplay looks for songs", model.musicState.value.autoplayLoading)
        answer.countDown()
        await("autoplay is done", seconds = 30) { !model.musicState.value.autoplayLoading }
        assertEquals("songs in the queue", if (finds) 3 else 2, model.musicState.value.queue.size)
        pass(1_000)
    }

    private fun endSong1() {
        Player.endSong()
        await("Song 1 ends") { model.musicState.value.buffering }
        assertTrue("the app still counts as playing", model.musicState.value.playing)
    }

    @Test fun nextAfterTheLastSongEndedStopsWhenAutoplayFindsNothing() {
        whileAutoplayLooksForSongs({ endSong1() }, { model.music.next() }, finds = false)
        assertEquals("the queue says why it stops", noneLeft, model.musicState.value.error)
        assertFalse("nothing plays or loads", model.musicState.value.playing || model.musicState.value.buffering)
        assertEquals(listOf("A-1"), opened)
    }

    /** Song 1 has ended and the player waits for autoplay when [callOff] ends the search. */
    private fun assertTheQueueStops(why: String?, callOff: () -> Unit) {
        val answer = startAutoplaySearch(finds = true)
        endSong1()
        pass(600)
        assertTrue("autoplay looks for songs", model.musicState.value.autoplayLoading)
        assertTrue("the phone stays awake", Engine.playerActive)
        callOff()
        answer.countDown()
        pass(1_000)
        assertFalse("nothing plays or loads", model.musicState.value.playing || model.musicState.value.buffering)
        assertTrue("the queue is at its end", model.musicState.value.finished)
        assertEquals(why, model.musicState.value.error)
        assertFalse("the phone may sleep", Engine.playerActive)
        assertEquals(listOf("A-1"), opened)
    }

    @Test fun clearAfterTheLastSongEndedStopsTheQueue() = assertTheQueueStops(why = null) { model.music.clearUpNext() }

    @Test fun autoplayOffAfterTheLastSongEndedStopsTheQueue() =
        assertTheQueueStops(why = noneLeft) { model.music.toggleAutoplay() }

    @Test fun clearWhileASongPlaysOnlyEmptiesTheList() {
        val answer = startAutoplaySearch(finds = true)
        model.music.clearUpNext()
        assertEquals("nothing is up next", 0, model.musicState.value.upNextCount)
        answer.countDown()
        pass(1_000)
        assertTrue("Song 1 plays on", playing("A-1") && model.musicState.value.playing)
        assertFalse(model.musicState.value.finished)
        assertTrue("the phone stays awake", Engine.playerActive)
        assertEquals(listOf("A-1"), opened)
    }

    /** What plays, and then what follows, after [play] on an empty player with Shuffle on, for ten fixed seeds. */
    private fun ordersWithShuffleOn(play: () -> Unit): List<List<String>> = (0 until 10).map { seed ->
        model.music.stopMusic()
        if (!model.musicState.value.shuffle) model.music.toggleShuffle()
        model.music.shuffleRandom = Random(seed)
        play()
        model.musicState.value.let { state -> state.orderedTracks.drop(state.index).map { it.key } }
    }

    @Test fun playNextOnAnEmptyPlayerStartsAtTheFirstSongAlsoWithShuffleOn() {
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3), notLookedUp(4), notLookedUp(5))
        val songs = model.catalog.value.allTracks.map { it.toTrackItem() }.sortedBy { it.key }
        fun assertStartsAt(first: String) {
            val adds = listOf(
                "Play next" to { model.music.playNext(songs, "Album A"); Unit },
                "Add to queue" to { model.music.playLast(songs, "Album A"); Unit },
            )
            for ((name, add) in adds) {
                val orders = ordersWithShuffleOn(add)
                assertEquals("$name starts at", List(10) { first }, orders.map { it.first() })
                assertTrue("$name shuffles the rest", orders.distinct().size > 1)
            }
        }
        assertStartsAt("A-1")
        library(nobodyHasIt(1), notLookedUp(2), notLookedUp(3), notLookedUp(4), notLookedUp(5))
        assertStartsAt("A-2")
    }

    @Test fun shufflePlayStillStartsAtAnySong() {
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3), notLookedUp(4), notLookedUp(5))
        val songs = model.catalog.value.allTracks.map { it.toTrackItem() }.sortedBy { it.key }
        val orders = ordersWithShuffleOn { model.music.playTrackList(songs, -1, "Album A", shuffleOn = true) }
        assertTrue("the first song differs: $orders", orders.map { it.first() }.distinct().size > 1)
    }

    @Test fun nextWhileASongPlaysKeepsItWhenAutoplayFindsNothing() {
        whileAutoplayLooksForSongs({ model.music.next() }, finds = false)
        assertEquals("the app says why", noneLeft, model.notice.value)
        assertTrue("Song 1 plays on", playing("A-1") && model.musicState.value.playing)
        assertEquals(null, model.musicState.value.error)
        assertEquals(listOf("A-1"), opened)
    }

    @Test fun theSongThatAutoplayFindsFollowsTheLastOne() {
        whileAutoplayLooksForSongs({ endSong1() })
        await("Song 3 plays") { playing("B-3") }
        assertEquals(listOf("A-1", "B-3"), opened)
    }

    @Test fun pauseAfterNextStaysPausedWhenAutoplayFindsASong() {
        whileAutoplayLooksForSongs({ model.music.next() }, { model.music.pause() })
        assertEquals("nothing starts after Pause", listOf("A-1"), opened)
        assertFalse(model.musicState.value.playing)
    }

    @Test fun nextAfterPausePlaysTheSongThatAutoplayFinds() {
        whileAutoplayLooksForSongs({ model.music.pause() }, { model.music.next() })
        await("Song 3 plays") { playing("B-3") }
        assertEquals(listOf("A-1", "B-3"), opened)
    }

    @Test fun aSongThatIsAddedEndsOnlyTheMessageThatNothingIsLeft() {
        holders += "A-1"
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3, album = "B"))
        if (model.musicState.value.autoplay) model.music.toggleAutoplay()
        val songs = model.catalog.value.allTracks.map { it.toTrackItem() }.sortedBy { it.key }
        model.music.playTrackList(songs.take(2), 0, "Album A", shuffleOn = false)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), notLookedUp(3, album = "B"))
        Player.endSong()
        await("the queue stops") { model.musicState.value.error == noneLeft }
        model.music.playLast(songs.subList(1, 2))
        assertEquals("nobody has the added song either", noneLeft, model.musicState.value.error)
        model.music.playLast(songs.drop(2))
        assertEquals("a device may have this one", null, model.musicState.value.error)

        // Song 3 is asked for, and nobody sends it.
        model.music.playTrackList(songs.drop(2), 0, "Album B", shuffleOn = false)
        await("the song fails", seconds = 40, speed = 10) { model.musicState.value.error != null }
        pass(600)
        val why = model.musicState.value.error
        model.music.playLast(songs.take(1))
        assertEquals("a failed song still says why", why, model.musicState.value.error)
    }

    @Test fun thePlayerAnswersWhenNobodyHasTheSongToQueue() {
        holders += "A-1"
        start(notLookedUp(1), notLookedUp(2))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(nobodyHasIt(1), notLookedUp(2))
        loadSheetStrings()
        model.openMusicPlayer()
        pass(600)
        // The app's own notice, which the player covers, can be tapped; the player's text cannot.
        fun inThePlayer(text: String) = exists(hasText(text) and !hasClickAction())
        for (name in listOf("Play next", "Add to queue")) {
            model.notice.value = null
            pass(600)
            assertFalse("$name: no message yet", inThePlayer(noneHere))
            press("the song's menu", hasContentDescription("More for Song 1"))
            pass(600)
            press(name, hasText(name) and hasClickAction())
            assertTrue("$name: the player says why", inThePlayer(noneHere))
        }
        model.notice.value = "Another message"
        pass(600)
        assertFalse("other messages stay out of the player", inThePlayer("Another message"))
    }

    @Test fun aSongOnRepeatThatNobodyHasGivesWayToTheNext() {
        holders += listOf("A-1", "A-2")
        start(notLookedUp(1), notLookedUp(2))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        while (model.musicState.value.repeat != RepeatMode.One) model.music.cycleRepeat()
        library(nobodyHasIt(1), devicesHaveIt(2, 1))
        Player.endSong()
        await("Song 2 plays") { playing("A-2") }
        assertEquals(listOf("A-1", "A-2"), opened)
    }

    @Test fun nextInTheRadioDoesNotPlayTheArtistItJustDropped() {
        holders += listOf("A-1", "A-2", "B-3")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3, album = "B"))
        val songs = model.catalog.value.allTracks.map { it.toTrackItem() }.sortedBy { it.key }
        model.music.playTrackList(songs, 0, GLOBAL_RADIO_SOURCE_LABEL, shuffleOn = false)
        await("Song 1 plays") { playing("A-1") }
        model.music.next()
        await("another song plays") { opened.size == 2 }
        assertEquals("a quick skip drops the artist", listOf("A-1", "B-3"), opened)
    }

    @Test fun aTapWhileAutoplayLooksForSongsIsNotSkipped() {
        holders += listOf("A-1", "A-2")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        if (!model.musicState.value.autoplay) model.music.toggleAutoplay()
        tapSong(2)
        await("Song 2 plays") { playing("A-2") }
        library(devicesHaveIt(1, 1), devicesHaveIt(2, 1), nobodyHasIt(3))
        val answer = CountDownLatch(1)
        goOffline(answer)
        model.music.next()
        assertTrue("autoplay looks for songs", model.musicState.value.autoplayLoading)
        model.music.jumpTo(0)
        await("Song 1 plays") { playing("A-1") }
        assertTrue("autoplay still looks", model.musicState.value.autoplayLoading)
        answer.countDown()
        await("autoplay is done", seconds = 30) { !model.musicState.value.autoplayLoading }
        pass(1_000)
        assertEquals("the tapped song plays on", listOf("A-2", "A-1"), opened)
    }

    // The songs' own channel is still loading.
    @Test fun anotherNetworkAlsoEndsTheMarksOfQueuedSongsThatAreNotListed() =
        anotherNetworkEndsQueuedMarksWhileTheListHolds(notLookedUp(9, album = "Z").put("source", "other"))

    @Test fun anotherNetworkAlsoEndsTheMarksOfQueuedSongsWhenTheListIsEmpty() =
        anotherNetworkEndsQueuedMarksWhileTheListHolds()

    private fun anotherNetworkEndsQueuedMarksWhileTheListHolds(vararg listed: JSONObject) {
        holders += listOf("A-1", "A-2")
        val songs = arrayOf(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        start(*songs)
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), notLookedUp(3))
        library(*listed)
        assertEquals("the queue keeps its songs", 3, model.musicState.value.queue.size)
        shadowOf(activity.getSystemService(ConnectivityManager::class.java)).networkCallbacks
            .forEach { it.onAvailable(ShadowNetwork.newInstance(9)) }
        pass(600)
        Engine.library = songs.toList()
        model.music.next()
        await("another song plays") { opened.size == 2 }
        assertEquals("the new network may reach Song 2", listOf("A-1", "A-2"), opened)
    }

    @Test fun playNextDoesNotPromiseSongsThatNobodyHas() {
        holders += "B-3"
        start(nobodyHasIt(1), nobodyHasIt(2), notLookedUp(3, album = "B"))
        fun playAlbumNext(name: String) {
            model.notice.value = null
            openPreview(name)
            pass(600)
            press("Play Next", hasText("Play Next") and hasClickAction())
        }
        playAlbumNext("Album A")
        assertEquals("with an empty queue", noneHere, model.notice.value)
        assertFalse(model.musicState.value.hasQueue)

        model.openMusicLibrary(ListenTab.Tracks)
        pass(600)
        tapSong(3)
        await("Song 3 plays") { playing("B-3") }
        playAlbumNext("Album A")
        assertEquals("while a song plays", noneHere, model.notice.value)
        playAlbumNext("Album B")
        assertEquals("a song that a device may have", "Playing Album B next", model.notice.value)
    }

    @Test fun aSongIsNotLoadedAheadOnceNobodyHasIt() {
        holders += listOf("A-1", "A-2")
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        await("the next song is loaded ahead", speed = 4) { "A-2" in Engine.warmed }
        // Loading ahead starts after 4 s of real time, which the app's clock does not move.
        val field = model.music.javaClass.getDeclaredField("prefetchJob").apply { isAccessible = true }
        fun plannedLoad() = field.get(model.music) as Job?
        val loadOfSong2 = plannedLoad()
        model.music.next()
        await("Song 2 plays") { playing("A-2") }
        library(devicesHaveIt(1, 1), devicesHaveIt(2, 1), nobodyHasIt(3))
        await("the planned load ended", seconds = 10) {
            plannedLoad().let { it != null && it !== loadOfSong2 && it.isCompleted }
        }
        assertFalse("the lookup ended before the load began", "A-3" in Engine.warmed)
    }

    @Test fun aShuffleOfSongsThatNobodyHasLeavesTheMusicPlaying() {
        holders += "A-1"
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3, album = "B"))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(nobodyHasIt(1), nobodyHasIt(2), nobodyHasIt(3, album = "B"))
        val queue = model.musicState.value.orderedTracks.map { it.key }
        press("Shuffle all", hasTestTag("library.shuffleAll"))
        assertEquals(noneHere, model.notice.value)
        assertTrue("the message is on screen", exists(hasText(noneHere)))
        pass(1_000)
        assertTrue("the song plays on", playing("A-1") && model.musicState.value.playing)
        assertEquals("the queue is unchanged", queue, model.musicState.value.orderedTracks.map { it.key })
        assertEquals(listOf("A-1"), opened)
    }

    @Test fun shuffleInThePreviewIsNotATapOnItsFirstSong() {
        start(nobodyHasIt(1), nobodyHasIt(2))
        openPreview("Album A")
        pass(600)
        press("Shuffle", hasText("Shuffle") and hasClickAction())
        assertEquals(noneHere, model.notice.value)
        pass(1_000)
        assertEquals("nothing opens", emptyList<String>(), opened)
    }

    @Test fun shuffleOnTheArtistInSearchIsNotATapOnTheFirstSong() {
        start(nobodyHasIt(1), nobodyHasIt(2))
        model.selectRoom(Room.Search)
        model.query.value = "Artist A"
        val shuffle = hasContentDescription("Shuffle") and hasClickAction()
        await("the artist is found") { exists(shuffle) }
        press("Shuffle", shuffle)
        assertEquals(noneHere, model.notice.value)
        pass(1_000)
        assertEquals("nothing opens", emptyList<String>(), opened)
    }

    @Test fun shuffleStartsWithASongThatADeviceMayHave() {
        holders += "A-3"
        start(nobodyHasIt(1), nobodyHasIt(2), notLookedUp(3), nobodyHasIt(4))
        assertEquals("all four are listed", 4, titles().size)
        press("Shuffle all", hasTestTag("library.shuffleAll"))
        await("a song plays") { playing("A-3") }
        assertEquals(listOf("A-3"), opened)
    }

    @Test fun aQueueThatNobodyHasStopsAndSaysSo() {
        holders += "A-1"
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        // Autoplay would look for other songs instead.
        if (model.musicState.value.autoplay) model.music.toggleAutoplay()
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), nobodyHasIt(3))
        Player.endSong()
        await("the queue goes on or stops") { opened.size > 1 || model.musicState.value.error != null }
        assertEquals("no song is left to open", listOf("A-1"), opened)
        assertEquals(noneLeft, model.musicState.value.error)

        // Every song is marked, and the queue repeats.
        library(nobodyHasIt(1), nobodyHasIt(2), nobodyHasIt(3))
        while (model.musicState.value.repeat != RepeatMode.All) model.music.cycleRepeat()
        press("Shuffle all", hasTestTag("library.shuffleAll"))
        pass(2_000)
        assertEquals("Shuffle opens nothing", listOf("A-1"), opened)
        assertEquals(noneLeft, model.musicState.value.error)
        assertFalse(model.musicState.value.playing || model.musicState.value.buffering)
        model.music.next()
        pass(2_000)
        assertEquals("Next opens nothing", listOf("A-1"), opened)
        assertEquals(noneLeft, model.musicState.value.error)

        tapSong(2)
        await("a tap still tries its song") { opened.last() == "A-2" }
    }
}
