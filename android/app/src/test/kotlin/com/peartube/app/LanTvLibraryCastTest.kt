package com.peartube.app

import android.app.Application
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.job
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val BLOBS = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
private const val LINK = "peartube://watch/$BLOBS:0:16:0:1000000?id=clip%3Aone&title=Harbour%20Light"
/** What the TV reads of one request, headers included (TvRemoteServer; its own test holds it to this number). */
private const val TV_REQUEST_BYTES = 65_536

/** A TV on this network: records each load and command, and reports the player state that the test sets. */
private class FakeTv(private val capabilities: List<String>, private val namesLoads: Boolean = true) : AutoCloseable {
    val loads = CopyOnWriteArrayList<JSONObject>()
    val commands = CopyOnWriteArrayList<JSONObject>()
    @Volatile var player: (JSONObject) -> Unit = { it.put("loadState", "opening") }
    /** The size of the largest request, headers included. */
    @Volatile var requestBytes = 0
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))

    init {
        thread(isDaemon = true) {
            while (true) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                runCatching { client.use(::answer) }
            }
        }
    }

    fun device(platform: String) =
        LanTvCastDevice(id = "tv", name = "Living Room", host = "127.0.0.1", port = server.localPort, platform = platform)

    fun plays(positionMs: Long) {
        player = {
            it.put("loadState", "loaded").put("status", "playing").put("playing", true).put("positionMs", positionMs)
                .put("durationMs", 5_400_000).put("entry", JSONObject().put("title", "Harbour Light"))
        }
    }

    private fun answer(socket: Socket) {
        val input = socket.getInputStream().buffered()
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) head.append(input.read().toChar())
        val lines = head.lines()
        val path = lines.first().split(' ')[1]
        val length = lines.firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }?.substringAfter(':')?.trim()?.toInt() ?: 0
        val body = input.readNBytes(length).decodeToString()
        requestBytes = maxOf(requestBytes, head.length + length)
        if (path == "/cast/load") loads += JSONObject(body)
        if (path == "/cast/command") commands += JSONObject(body)
        val state = JSONObject().put("status", "idle").put("capabilities", JSONArray(capabilities))
        loads.lastOrNull()?.let { load ->
            player(state)
            if (namesLoads) state.put("loadId", load.optString("loadId")) else state.remove("loadState")
        }
        val reply = JSONObject().put("ok", true).put("state", state).toString().toByteArray()
        socket.getOutputStream().apply {
            write("HTTP/1.1 200 OK\r\nContent-Length: ${reply.size}\r\nConnection: close\r\n\r\n".toByteArray() + reply)
            flush()
        }
    }

    override fun close() = server.close()
}

/** The phone casts a title of its library to a TV of the list that is not paired. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowLanTvDiscovery::class, ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.LanTvCastClient"],
)
class LanTvLibraryCastTest {
    private lateinit var model: AppModel

    @Before
    fun start() {
        model = AppModel(RuntimeEnvironment.getApplication())
        model.status.value = Status.from(JSONObject().put("apiUrl", "http://peartube.ipc"))
    }

    private val film = Entry(
        key = "channel:$BLOBS/clip:one",
        id = "clip:one",
        title = "Harbour Light",
        size = 1_000_000L,
        sha256 = "",
        local = false,
        streamUrl = "http://peartube.ipc/v1/blob?key=one",
        magnetUrl = LINK,
        sourceKind = "channel",
    )

    private fun choose(entry: Entry) {
        model.entries.value = listOf(entry)
        model.activeVideo.value = ActiveVideo(entry)
        model.pendingCast.value = PendingCast(entryKey = entry.key, title = entry.title, startPositionMs = 60_000L, id = entry.id, entry = entry)
        model.showTvsDialog.value = true
    }

    @Test
    fun aFilmGoesAsItsLinkAndThePhoneWaitsUntilTheTvPlays() = FakeTv(listOf("watchLink")).use { tv ->
        choose(film)
        model.castToLanTv(tv.device("androidtv"))
        pump { tv.loads.isNotEmpty() }

        val load = tv.loads.single()
        assertEquals(LINK, load.optString("watchLink"))
        assertEquals("", load.optString("streamUrl"))
        assertEquals(60_000L, load.optLong("startPositionMs"))

        settle()
        assertNotNull("the phone's player stays while the TV opens the film", model.activeVideo.value)
        assertNull(model.notice.value)
        // A player that opened and does not move yet is not playing.
        tv.plays(0L)
        settle()
        assertNotNull(model.activeVideo.value)

        tv.plays(60_400L)
        pump { model.notice.value != null }
        assertEquals("Playing on Living Room", model.notice.value)
        assertNull(model.activeVideo.value)
        assertNull(model.chromecastError.value)
    }

    @Test
    fun aTvWithAnOlderAppGetsNoLoadAndTheUserReadsWhatWorks() = FakeTv(listOf("dpad", "media")).use { tv ->
        choose(film)
        model.castToLanTv(tv.device("androidtv"))
        pump { model.chromecastError.value != null || model.notice.value != null }

        assertEquals(emptyList<JSONObject>(), tv.loads.toList())
        assertTrue(model.chromecastError.value.orEmpty(), model.chromecastError.value.orEmpty().contains("Pair the TV"))
        assertNull(model.notice.value)
        assertNotNull(model.activeVideo.value)
    }

    @Test
    fun anAppleTvIsNotSaidToPair() = FakeTv(listOf("media")).use { tv ->
        choose(film)
        model.castToLanTv(tv.device("tvos"))
        pump { model.chromecastError.value != null || model.notice.value != null }

        assertEquals(emptyList<JSONObject>(), tv.loads.toList())
        val said = model.chromecastError.value.orEmpty()
        assertTrue(said, said.contains("Living Room"))
        assertTrue(said, !said.contains("pair", ignoreCase = true))
    }

    @Test
    fun anAppleTvWithARelayGetsTheKeyOfTheTitle() = FakeTv(listOf("media", "entryKey")).use { tv ->
        choose(film)
        model.castToLanTv(tv.device("tvos"))
        pump { tv.loads.isNotEmpty() || model.chromecastError.value != null }
        assertNull(model.chromecastError.value)

        assertEquals(film.key, tv.loads.single().optString("entryKey"))
        assertEquals(LINK, tv.loads.single().optString("watchLink"))
        tv.plays(60_000L)
        settle()
        tv.plays(61_000L)
        pump { model.notice.value != null }
        assertEquals("Playing on Living Room", model.notice.value)
    }

    @Test
    fun aRefusalOfTheTvIsShownAndThePhoneKeepsItsPlayer() = FakeTv(listOf("watchLink")).use { tv ->
        tv.player = { it.put("loadState", "failed").put("loadError", "The TV couldn’t open this title") }
        choose(film)
        model.castToLanTv(tv.device("androidtv"))
        pump { model.chromecastError.value != null || model.notice.value != null }

        assertEquals(
            "Living Room can’t play this. The TV couldn’t open this title. Pair the TV to play titles that this list can’t.",
            model.chromecastError.value,
        )
        assertNotNull(model.activeVideo.value)
        assertNotNull("the choice of another TV stays open", model.pendingCast.value)
    }

    @Test
    fun aTvThatNeverPlaysIsStoppedAndNamed() = FakeTv(listOf("watchLink")).use { tv ->
        choose(film)
        model.castToLanTv(tv.device("androidtv"))
        pump(rounds = 1_200) { model.chromecastError.value != null || model.notice.value != null }
        pump { tv.commands.isNotEmpty() }

        assertEquals(
            "Living Room did not start playing in time. Pair the TV to play titles that this list can’t.",
            model.chromecastError.value,
        )
        assertEquals(listOf("stop"), tv.commands.map { it.optString("action") })
        assertNotNull(model.activeVideo.value)
    }

    @Test
    fun aPrivateTitleDoesNotLeaveThePhone() = FakeTv(listOf("watchLink")).use { tv ->
        choose(film.copy(isPrivate = true))
        model.castToLanTv(tv.device("androidtv"))
        pump { model.chromecastError.value != null || model.notice.value != null }

        assertEquals(emptyList<JSONObject>(), tv.loads.toList())
        assertTrue(model.chromecastError.value.orEmpty().contains("private"))
    }

    @Test
    fun aDirectAddressStillReachesATvWithAnOlderApp() = FakeTv(listOf("media"), namesLoads = false).use { tv ->
        val clip = film.copy(key = "ext:clip", streamUrl = "http://10.0.0.5:8080/clip.mkv", magnetUrl = "", sourceKind = "external")
        model.pendingCast.value = PendingCast(entryKey = clip.key, title = clip.title, startPositionMs = 0L, streamUrl = clip.streamUrl, id = clip.id, entry = clip)
        var at = 0L
        tv.player = { it.put("status", "playing").put("playing", true).put("positionMs", at.also { at += 700 }) }
        model.castToLanTv(tv.device("tvos"))
        pump { model.notice.value != null || model.chromecastError.value != null }

        assertEquals(clip.streamUrl, tv.loads.single().optString("streamUrl"))
        assertEquals("Playing on Living Room", model.notice.value)
    }

    @Test
    fun stoppingTheTvKeepsItsPositionOnThePhone() = FakeTv(listOf("watchLink")).use { tv ->
        choose(film)
        model.castToLanTv(tv.device("androidtv"))
        pump { tv.loads.isNotEmpty() }
        tv.plays(60_000L)
        settle()
        tv.plays(1_800_000L)
        pump { model.notice.value != null }
        assertEquals("Playing on Living Room", model.notice.value)

        model.controlLanTv("stop")
        pump { tv.commands.any { it.optString("action") == "stop" } }
        assertEquals(1_800_000L, model.watchHistory.value[film.key]?.positionMs)
    }

    @Test
    fun aLongQueueGoesWithItsTrackInOneRequest() = FakeTv(listOf("watchLink")).use { tv ->
        castQueue(tv, 400) { "Song $it" }
        assertEquals(model.chromecastError.value, 1, tv.loads.size)
        val load = tv.loads.single()
        assertEquals("song-200", load.optString("entryKey"))
        val queue = load.optJSONArray("queue") ?: JSONArray()
        val index = load.optInt("queueIndex", -1)
        assertEquals("song-200", queue.optJSONObject(index)?.optString("entryKey"))
        assertTrue("${queue.length()} tracks", queue.length() <= 100)
        assertTrue("the next tracks come first", queue.length() - index > 50)
        assertTrue("the TV reads up to 64 KiB", tv.requestBytes <= TV_REQUEST_BYTES)
    }

    @Test
    fun aQueueWithNamesOfManyBytesFitsInOneRequest() = FakeTv(listOf("watchLink")).use { tv ->
        castQueue(tv, 400) { "🎹🌙第${it}番" + "夜想曲の調べ".repeat(20) }
        assertEquals(model.chromecastError.value, 1, tv.loads.size)
        val load = tv.loads.single()
        val queue = load.optJSONArray("queue") ?: JSONArray()
        assertTrue("${queue.length()} tracks", queue.length() > 10)
        assertEquals("song-200", queue.optJSONObject(load.optInt("queueIndex", -1))?.optString("entryKey"))
        assertTrue("${tv.requestBytes} bytes", tv.requestBytes <= TV_REQUEST_BYTES)
    }

    /** Casts the track at 200 of a queue of [count] tracks, named by [name]. */
    private fun castQueue(tv: FakeTv, count: Int, name: (Int) -> String) {
        val tracks = (0 until count).map { i ->
            val entry = film.copy(key = "song-$i", id = "track:$i", title = name(i))
            TrackItem(entry = entry, title = name(i), artist = "Band", album = name(i), albumKey = "album", hue = 0, seed = 1L, trackNo = "$i")
        }
        @Suppress("UNCHECKED_CAST")
        val music = privateField(model.music, "_state") as MutableStateFlow<MusicState>
        music.value = MusicState(queue = tracks, order = tracks.indices.toList(), index = 200)
        model.openCastSheetForMusic()
        model.castToLanTv(tv.device("androidtv"))
        pump { tv.loads.isNotEmpty() || model.chromecastError.value != null }
    }

    private fun pump(rounds: Int = 300, until: () -> Boolean) {
        repeat(rounds) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            if (until()) return
            Thread.sleep(10)
        }
    }

    private fun settle() = repeat(60) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
        Thread.sleep(10)
    }

    // As LanTvDiscoveryModelTest: ends the scopes and the worklet thread AppModel, Worker and EngineBridge own.
    @After
    fun shutDown() {
        model.onCleared()
        val worker = model.worker
        val bridge = privateField(worker, "bridge")
        val jobs = listOf(
            (privateField(model, "scope") as CoroutineScope).coroutineContext.job,
            (privateField(worker, "scope") as CoroutineScope).coroutineContext.job,
            (privateField(bridge, "writerScope") as CoroutineScope).coroutineContext.job,
        )
        jobs.forEach { it.cancel() }
        val lifecycle = privateField(worker, "lifecycle") as ExecutorCoroutineDispatcher
        lifecycle.close()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (jobs.any { !it.isCompleted } && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        (lifecycle.executor as ExecutorService).awaitTermination(10, TimeUnit.SECONDS)
    }

    private fun privateField(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!
}
