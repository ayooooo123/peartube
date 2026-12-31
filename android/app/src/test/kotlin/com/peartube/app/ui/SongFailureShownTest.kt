package com.peartube.app.ui

import android.app.Application
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.printToString
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ListenTab
import com.peartube.app.MusicMeta
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.player.ByteSourceCallback
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.app.toTrackItem
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.MediaOpenRes
import com.peartube.shared.PearTubeIpcCommands
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

/**
 * A library song whose bytes the engine cannot supply: the mini player says why, and Play tries again.
 * The native player is shadowed as it behaves: it retries a failing read and shows only "buffering", and after a
 * minute it ends for good with its own fixed text. Without [Player.retries] it ends at once, to keep that test short.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, SongFailureShownTest.Player::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player.NativePlayer"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SongFailureShownTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var model: AppModel
    private val transportScope = CoroutineScope(Dispatchers.IO)
    private var bridge: EngineBridge? = null
    private val opensAtStart = Player.opens.get()

    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            val opens = AtomicLong()
            @Volatile var retries = false

            /** Reads wait for the app's own limit in real time, not on the app's clock. */
            @Volatile var realLimit = false
            @Volatile var gotBytes = false
            private val closed = ConcurrentHashMap.newKeySet<Long>()

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @Implementation
            fun openWithSource(size: Long, hint: String?, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, source: ByteSourceCallback): Long {
                val handle = opens.incrementAndGet()
                fun read(): Int {
                    val n = if (realLimit) source.readAt(0L, ByteBuffer.allocateDirect(64 * 1024), 64 * 1024) else readOnAppClock(source)
                    if (n > 0) gotBytes = true
                    return n
                }
                if (retries) {
                    thread(isDaemon = true) { while (handle !in closed && read() < 0) Thread.sleep(50) }
                } else {
                    read()
                }
                return handle
            }
            @JvmStatic @Implementation fun close(handle: Long) { closed += handle }
            @JvmStatic @Implementation fun play(handle: Long) {}
            @JvmStatic @Implementation fun pause(handle: Long) {}
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun state(handle: Long): String =
                if (retries) """{"positionMs":0,"playing":true,"buffering":true,"ended":false,"tracks":[]}"""
                else """{"positionMs":0,"playing":false,"buffering":false,"ended":false,"error":"IPC media read failed","tracks":[]}"""
        }
    }

    /** Media reads the fake engine leaves unanswered before it sends bytes; a refused open never reaches a read. */
    @Volatile private var silentReads = Long.MAX_VALUE
    private val reads = AtomicLong()

    /** An engine that refuses each media open with [reason], or opens it when null. */
    private fun engine(reason: String?) = object : EngineTransport {
        val client = CompletableDeferred<(ByteArray) -> Unit>()
        override val supportsBinaryRpc: Boolean = true
        override suspend fun sendBytes(data: ByteArray) {
            val dec = CompactDecoder(data, 4, data.size)
            if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
            val id = dec.uint()
            val command = dec.uint()
            val enc = CompactEncoder(256)
            if (command == PearTubeIpcCommands.MEDIA_READ) {
                if (reads.incrementAndGet() <= silentReads) return
                enc.uint(BareRpcWire.TYPE_STREAM)
                enc.uint(id)
                enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
                enc.buffer(ByteArray(100))
                client.await()(BareRpcWire.frame(enc.toByteArray()))
                return
            }
            if (command != PearTubeIpcCommands.MEDIA_OPEN) return
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(reason != null)
            enc.uint(0L)
            if (reason != null) {
                enc.utf8(reason)
                enc.utf8("")
                enc.int(0L)
            } else {
                enc.buffer(MediaOpenRes(7L, 1_000_000L, true, "audio/flac", "flac", "a.flac").encode())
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
        Player.retries = false
        Player.realLimit = false
        Player.gotBytes = false
    }

    /** The wait limit under test reads the app's clock, which runs [speed] times as fast as the real one. */
    private fun await(what: String, seconds: Long = 5, speed: Long = 1, done: () -> Boolean) {
        awaitOnAppClock(seconds, speed, { "$what; error is: ${model.musicState.value.error}" }, done)
        rule.waitForIdle()
    }

    /** Lets [ms] pass on the app's clock. */
    private fun pass(ms: Long, speed: Long) {
        val end = SystemClock.uptimeMillis() + ms
        await("$ms ms pass", speed = speed) { SystemClock.uptimeMillis() >= end }
    }

    /** Ends the first silent read, which lasts 20 s. The clock is back at its normal speed before the read ends. */
    private fun passFirstRead() {
        await("the player reads the song") { reads.get() >= 1 }
        pass(18_000, speed = 10)
        await("the player reads again", seconds = 10) { reads.get() >= 2 }
    }

    private fun assertBarShows(text: String) {
        val shown = rule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()
        if (!shown) fail("no \"$text\"; error is: ${model.musicState.value.error}\n${rule.onAllNodes(isRoot()).printToString()}")
    }

    /** Plays the one song of a library whose engine answers a media open as [engine] does. */
    private fun playOneSong(refusal: String?, cachedBytes: Long = 0L, pinned: Boolean = false) {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        model = AppModel(activity.application)
        bridge = EngineBridge(transport = engine(refusal), onEvent = { _, _ -> }).also { b ->
            transportScope.launch { b.read() }
            ActiveEngineBridge.set(b)
        }
        val song = Entry(
            key = "A-1", id = "A-1", title = "Artist A · Album A", size = 1_000_000L, sha256 = "sha-A-1",
            local = false, cachedBytes = cachedBytes, pinned = pinned,
            streamUrl = "", sourceKind = "channel", season = 1, episode = 1,
            music = MusicMeta(title = "Song A1", artist = "Artist A"),
            // A lookup of it ended and found no device.
            healthOpen = true, swarmState = "settled", playable = false,
        )
        model.entries.value = listOf(song)
        val host = PlayerHost(activity)
        activity.setContent { App(model, host) }
        model.openMusicLibrary(ListenTab.Tracks)
        await("the library lists the song") { model.catalog.value.allTracks.isNotEmpty() }
        model.music.playTrackList(model.catalog.value.allTracks.map { it.toTrackItem() }, 0, "Library")
    }

    private fun assertPlayOpensItAgain() {
        val before = Player.opens.get()
        model.music.play()
        await("Play opens the song again") { Player.opens.get() == before + 1 }
        assertEquals("A-1", model.musicState.value.currentTrack?.key)
    }

    @Test fun theBarSaysWhyASongFailedAndPlayOpensItAgain() {
        playOneSong(refusal = "Media blob unavailable or locked")
        await("the error shows") { model.musicState.value.error != null }
        assertBarShows("Media blob unavailable or locked")
        assertPlayOpensItAgain()
    }

    @Test fun aSongNobodyCanSupplyStopsLoadingWithin40SecondsAndPlayOpensItAgain() {
        Player.retries = true
        playOneSong(refusal = null)
        await("the song starts to load") { model.musicState.value.buffering }
        val start = SystemClock.uptimeMillis()
        passFirstRead()
        await("the song stops loading", seconds = 40, speed = 4) { model.musicState.value.error != null }
        assertTrue("within 40 s on the app's clock", SystemClock.uptimeMillis() - start < 40_000L)
        assertFalse(model.musicState.value.playing)
        assertFalse(model.musicState.value.buffering)
        assertBarShows("Not on this phone, and no device that has it answered")
        assertPlayOpensItAgain()
    }

    @Test fun aSongThatIsPartlyHereSaysSo() {
        Player.realLimit = true
        playOneSong(refusal = null, cachedBytes = 400_000L)
        await("the error shows", seconds = 30) { model.musicState.value.error != null }
        assertBarShows("Only partly on this phone, and no device that has the rest answered")
    }

    @Test fun aSongThatIsStillDownloadingSaysSo() {
        playOneSong(refusal = null, cachedBytes = 400_000L, pinned = true)
        await("the error shows", seconds = 30, speed = 10) { model.musicState.value.error != null }
        assertBarShows("Still downloading, and no device that has it answered")
    }

    /** One silent read lasts 20 s; the bytes then arrive, so the 30 s limit must not stop the song. */
    @Test fun aSongWhoseBytesArriveLateIsNotStopped() {
        silentReads = 1
        Player.retries = true
        playOneSong(refusal = null)
        passFirstRead()
        await("the bytes arrive") { Player.gotBytes }
        pass(15_000, speed = 10)
        assertEquals(null, model.musicState.value.error)
        assertEquals(1L, Player.opens.get() - opensAtStart)
    }
}
