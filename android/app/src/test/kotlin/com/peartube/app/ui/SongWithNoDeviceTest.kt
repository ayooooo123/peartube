package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.ConnectivityManager
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Density
import com.peartube.app.AppModel
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ListenTab
import com.peartube.app.RepeatMode
import com.peartube.app.Room
import com.peartube.app.Screen
import com.peartube.app.SearchScope
import com.peartube.app.player.ByteSourceCallback
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.MediaOpenRes
import com.peartube.shared.PearTubeIpcCommands
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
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
import java.nio.ByteBuffer
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import kotlin.coroutines.Continuation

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
            return when (method) {
                "status", "start" -> JSONObject()
                "search" -> JSONArray(library)
                else -> throw WorkerException("not in this test: $method")
            }
        }

        companion object {
            @Volatile var library: List<JSONObject> = emptyList()
            val calls = CopyOnWriteArrayList<String>()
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
            private const val ENDED = """{"positionMs":200000,"durationMs":200000,"playing":false,"buffering":false,"ended":true,"tracks":[]}"""
            private const val FAILED = """{"positionMs":0,"playing":false,"buffering":false,"ended":false,"error":"IPC media read failed","tracks":[]}"""

            fun endSong() = states.replaceAll { _, state -> if (state == PLAYING) ENDED else state }

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @Implementation
            fun openWithSource(size: Long, hint: String?, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, source: ByteSourceCallback): Long {
                val handle = handles.incrementAndGet()
                states[handle] = LOADING
                thread(isDaemon = true) {
                    val read = source.readAt(0L, ByteBuffer.allocateDirect(64 * 1024), 64 * 1024)
                    states.replace(handle, if (read > 0) PLAYING else FAILED)
                }
                return handle
            }
            @JvmStatic @Implementation fun close(handle: Long) { states.remove(handle) }
            @JvmStatic @Implementation fun play(handle: Long) {}
            @JvmStatic @Implementation fun pause(handle: Long) {}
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
                    opened += Engine.library.map { it.getString("key") }.first { it in request }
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
        Engine.library = emptyList()
        Engine.calls.clear()
    }

    // What the engine can say about a song that is not saved here.
    private fun notLookedUp(n: Int, album: String = "A") = song(n, album, open = false, swarm = "idle", seeders = 0)
    private fun lookupRuns(n: Int) = song(n, "A", open = true, swarm = "discovering", seeders = 0)
    private fun lookupFailed(n: Int) = song(n, "A", open = true, swarm = "idle", seeders = 0)
    private fun nobodyHasIt(n: Int, album: String = "A") = song(n, album, open = true, swarm = "settled", seeders = 0)
    private fun devicesHaveIt(n: Int, seeders: Int) = song(n, "A", open = true, swarm = "settled", seeders = seeders)
    private fun saved(n: Int) = notLookedUp(n).put("local", true).put("cachedBytes", 1_000_000L).put("playable", true)

    private fun song(n: Int, album: String, open: Boolean, swarm: String, seeders: Int) = JSONObject()
        .put("key", "$album-$n").put("id", "mb:$album:s01e0$n").put("title", "Artist $album · Album $album")
        .put("size", 1_000_000L).put("sha256", "sha-$album-$n").put("local", false).put("cachedBytes", 0L)
        .put("streamUrl", "").put("source", "source").put("sourceKind", "channel").put("season", 1).put("episode", n)
        .put("music", JSONObject().put("title", "Song $n").put("artist", "Artist $album"))
        .put("open", open).put("swarmState", swarm).put("seeders", seeders).put("playable", seeders > 0)

    /** The engine reports a change, and the app asks for its list again. */
    private fun library(vararg songs: JSONObject) {
        Engine.library = songs.toList()
        val before = Engine.calls.count { it == "search" }
        model.worker.javaClass.getDeclaredMethod("dispatchEvent", String::class.java, JSONObject::class.java)
            .apply { isAccessible = true }.invoke(model.worker, "update", JSONObject())
        await("the app reads the list again") { Engine.calls.count { it == "search" } > before }
        pass(600)
    }

    private fun start(vararg songs: JSONObject, fontScale: Float = 1f) {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        model = AppModel(activity.application)
        bridge = EngineBridge(transport = media, onEvent = { _, _ -> }).also { b ->
            transportScope.launch { b.read() }
            ActiveEngineBridge.set(b)
        }
        val host = PlayerHost(activity)
        activity.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) { App(model, host) }
        }
        model.openMusicLibrary(ListenTab.Tracks)
        library(*songs)
    }

    /** Moves the app's clock by the real time that passed. */
    private fun await(what: String, seconds: Long = 10, done: () -> Boolean) {
        var last = System.nanoTime()
        val end = last + seconds * 1_000_000_000L
        while (!done()) {
            Thread.sleep(20)
            val now = System.nanoTime()
            if (now > end) fail("timed out: $what; player: ${model.musicState.value.let { "${it.currentTrack?.key} ${it.error}" }}")
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofNanos(now - last))
            last = now
        }
        rule.waitForIdle()
    }

    private fun pass(ms: Long) {
        val end = System.nanoTime() + ms * 1_000_000L
        await("$ms ms pass") { System.nanoTime() > end }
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
        await("the song fails", seconds = 40) { model.musicState.value.error != null }
    }

    private val noDevice = "No device has it right now."
    private val checking = "Still checking who has a copy."

    @Test fun eachRowSaysWhatIsKnownAboutItsSong() {
        start(saved(1), devicesHaveIt(2, seeders = 2), lookupRuns(3), nobodyHasIt(4), notLookedUp(5))
        fun assertRows(where: String) {
            assertTrue("$where: a saved song is here", exists(row(1, "On this phone.")))
            assertTrue("$where: a song with devices counts them", exists(row(2, "Ripe. 2 copies to play from.")))
            assertTrue("$where: a running lookup reads as one", exists(row(3, checking)))
            assertTrue("$where: a song that nobody has says so", exists(row(4, noDevice)))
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
        Engine.library = listOf(nobodyHasIt(1), notLookedUp(2))
        failSong1()
        assertEquals("Not on this phone, and no device that has it answered", model.musicState.value.error)
        pass(600)
        assertTrue("the list marks the song without being asked", exists(row(1, noDevice)))
        library(notLookedUp(1), notLookedUp(2))
        assertTrue("the mark outlives the engine's memory", exists(row(1, noDevice)))

        // A device came back, but the engine has not looked again: only a tap finds out.
        holders += "A-1"
        tapSong(1)
        await("a marked song opens on a tap") { opened.size == 2 }
        await("and plays") { playing("A-1") }
        pass(600)
        assertFalse("the device that answered ends the mark", exists(row(1, noDevice)))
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
        start(nobodyHasIt(1))
        assertTrue(exists(row(1, noDevice)))
        val network = shadowOf(activity.getSystemService(ConnectivityManager::class.java))
        assertTrue("the app watches the network", network.networkCallbacks.isNotEmpty())
        network.networkCallbacks.forEach { it.onAvailable(ShadowNetwork.newInstance(9)) }
        pass(600)
        assertFalse("another network may reach the song", exists(row(1, noDevice)))
        library(nobodyHasIt(1))
        assertFalse("the verdict from the old network does not count", exists(row(1, noDevice)))
        library(lookupRuns(1))
        library(nobodyHasIt(1))
        assertTrue("a new lookup does", exists(row(1, noDevice)))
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
        val writes = listOf("acquire", "pin", "save", "import", "add", "publish")
        assertEquals("nothing is saved by itself", emptyList<String>(), Engine.calls.filter { c -> writes.any { c.startsWith(it, ignoreCase = true) } })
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

    @Test fun shuffleStartsWithASongThatADeviceMayHave() {
        holders += "A-3"
        start(nobodyHasIt(1), nobodyHasIt(2), notLookedUp(3), nobodyHasIt(4))
        assertEquals("all four are listed", 4, titles().size)
        press("Shuffle all", hasTestTag("library.shuffleAll"))
        await("a song plays") { playing("A-3") }
        assertEquals(listOf("A-3"), opened)
    }

    @Test fun aQueueThatNobodyHasStopsAndSaysSo() {
        val message = "No device has the songs left in this queue right now"
        holders += "A-1"
        start(notLookedUp(1), notLookedUp(2), notLookedUp(3))
        tapSong(1)
        await("Song 1 plays") { playing("A-1") }
        library(devicesHaveIt(1, 1), nobodyHasIt(2), nobodyHasIt(3))
        Player.endSong()
        await("the queue goes on or stops") { opened.size > 1 || model.musicState.value.error != null }
        assertEquals("no song is left to open", listOf("A-1"), opened)
        assertEquals(message, model.musicState.value.error)

        // Every song is marked, and the queue repeats.
        library(nobodyHasIt(1), nobodyHasIt(2), nobodyHasIt(3))
        while (model.musicState.value.repeat != RepeatMode.All) model.music.cycleRepeat()
        press("Shuffle all", hasTestTag("library.shuffleAll"))
        pass(2_000)
        assertEquals("Shuffle opens nothing", listOf("A-1"), opened)
        assertEquals(message, model.musicState.value.error)
        assertFalse(model.musicState.value.playing || model.musicState.value.buffering)
        model.music.next()
        pass(2_000)
        assertEquals("Next opens nothing", listOf("A-1"), opened)
        assertEquals(message, model.musicState.value.error)

        tapSong(2)
        await("a tap still tries its song") { opened.last() == "A-2" }
    }

    @Test fun pictures() = takePictures("normal", fontScale = 1f)
    @Test fun picturesWithLargeText() = takePictures("large", fontScale = 2f)

    /** Not a check: pictures of the list, the album and the player for a person to look at. */
    private fun takePictures(name: String, fontScale: Float) {
        val others = arrayOf(saved(2), devicesHaveIt(3, seeders = 2), lookupRuns(4), notLookedUp(5))
        start(notLookedUp(1), *others, fontScale = fontScale)
        Engine.library = listOf(nobodyHasIt(1), *others)
        failSong1()
        pass(600)
        capture("$name-tracks")
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.first().key))
        capture("$name-album")
        model.openMusicPlayer()
        capture("$name-player")
    }

    private fun capture(name: String) {
        model.error.value = null
        pass(800)
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/no-device").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        image.recycle()
    }
}
