package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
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
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.InetAddress
import java.net.Socket
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

private const val FILM = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
private const val SONG = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

private fun link(blobs: String) = "peartube://watch/$blobs:0:16:0:1000000?id=clip%3Aone&title=Harbour%20Light"

/** A TV node: `openUri` answers with the opened file, `search` with this TV's own library. */
private class NodeEngine : EngineTransport {
    val opened = CopyOnWriteArrayList<String>()
    val calls = CopyOnWriteArrayList<String>()
    @Volatile var library = JSONArray()
    @Volatile var openError: String? = null
    @Volatile var holdOpen = false
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val reply = JSONObject().put("id", req.getInt("id"))
        calls += req.getString("method")
        when (req.getString("method")) {
            "openUri" -> {
                val uri = req.getJSONObject("params").getString("uri")
                opened += uri
                if (holdOpen) return
                val error = openError
                if (error != null) {
                    reply.put("error", error)
                } else {
                    val blobs = uri.substringAfter("watch/").substringBefore(':')
                    reply.put("result", JSONObject().put("action", "watch").put("entry", entry("watch/$blobs:0", blobs)))
                }
            }
            "search" -> reply.put("result", library)
            else -> reply.put("result", JSONObject())
        }
        incoming.trySend(reply.toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    override fun suspend() {}

    override fun resume() {}
}

private fun entry(key: String, blobs: String) = JSONObject()
    .put("key", key)
    .put("id", "clip:one")
    .put("title", "Harbour Light")
    .put("size", 1_000_000)
    .put("streamUrl", "http://peartube.ipc/v1/blob?key=one")
    .put("magnetUrl", link(blobs))

/** A phone that is not paired loads titles over the TV's LAN port. Every request goes through the socket. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvLanLibraryCastTest {
    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()
    private lateinit var engine: NodeEngine
    private lateinit var model: TvModel
    private lateinit var server: TvRemoteServer

    @Before
    fun start() {
        engine = NodeEngine()
        model = TvModel(ctx, workerOn(engine))
        server = TvRemoteServer(ctx, { model.buildRemoteStateJson() }, model::handleRemoteCommand, model::handleRemoteLoad)
        server.start("Living Room")
    }

    @After
    fun stop() = server.stop()

    @Test
    fun aFilmPlaysFromTheTvsOwnNodeAtThePhonesPosition() {
        assertTrue("watchLink" in capabilities())

        val (status, _) = load(film().put("startPositionMs", 90_000))
        assertEquals(200, status)
        pump { model.activePlayback.value != null }

        assertEquals(listOf(link(FILM)), engine.opened.toList())
        val play = model.activePlayback.value
        assertNotNull("the film plays", play)
        assertEquals(TvPlaybackKind.Cast, play!!.kind)
        assertEquals("watch/$FILM:0", play.castSource?.key)
        assertEquals(90_000L, play.startPositionMs)
        // The player has it and shows nothing yet: not a word of "playing" to the phone.
        val state = state()
        assertEquals("load-1", state.optString("loadId"))
        assertEquals("opening", state.optString("loadState"))
        assertEquals(false, state.optBoolean("playing"))
    }

    @Test
    fun theAnswerToALoadIsAboutThatLoadAndNotTheOneBefore() {
        engine.holdOpen = true
        val (status, reply) = load(film())
        assertEquals(200, status)
        assertEquals("load-1", reply.getJSONObject("state").optString("loadId"))
        assertEquals("opening", reply.getJSONObject("state").optString("loadState"))
    }

    @Test
    fun onlyAWatchLinkIsTaken() {
        val links = listOf(
            "peartube://channel/$FILM?name=Stranger",
            "peartube://source/$FILM",
            "peartube://access/$FILM:1:$SONG",
            "peartube://meta/$FILM",
            "peartube://receiver/$FILM?token=ABCDEF",
            "peartube://watch/$FILM",
            "file:///data/local/tmp/film.mkv",
            FILM,
        )
        for (uri in links) {
            val (status, _) = load(film().put("watchLink", uri).put("streamUrl", ""))
            assertEquals("$uri is refused", 400, status)
        }
        // A good link does not carry a bad one in with it.
        val queue = JSONArray().put(film()).put(film().put("watchLink", links[0]))
        assertEquals(400, load(film().put("queue", queue).put("queueIndex", 0)).first)
        settle()
        assertEquals(emptyList<String>(), engine.opened.toList())
        assertNull(model.activePlayback.value)
    }

    @Test
    fun anAddressInsideThePhonesAppIsRefused() {
        val (status, _) = load(JSONObject().put("title", "Film").put("streamUrl", "http://peartube.ipc/v1/blob?key=one"))
        assertEquals(400, status)
        settle()
        assertNull(model.activePlayback.value)
    }

    /** All that the phone can tell of one load of FILM: each state it reads, and the lookups that take the TV's time. */
    private fun traces(flag: String?, openError: String?): Pair<List<String>, List<String>> {
        engine.library = JSONArray().put(entry("channel:$SONG/clip:one", if (flag == null) SONG else FILM).put(flag ?: "private", true))
        engine.openError = openError
        engine.opened.clear()
        engine.calls.clear()
        model.clearActivePlayback()
        val (status, reply) = load(film())
        assertEquals(200, status)
        val states = mutableListOf(reply.getJSONObject("state").toString())
        pump { engine.opened.isNotEmpty() || state().optString("loadState") == "failed" }
        settle()
        states += state().toString()
        return states to engine.calls.filter { it == "search" || it == "openUri" }
    }

    @Test
    fun aPrivateTitleOfThisTvReadsLikeOneThatTheTvDoesNotKnow() {
        for (openError in listOf(null, "no peers")) {
            val unknown = traces(flag = null, openError)
            assertEquals(listOf(link(FILM)), engine.opened.toList())
            assertTrue("an unknown title gets an answer", unknown.first.last().contains("\"loadId\":\"load-1\""))
            for (flag in listOf("private", "locked")) {
                val hidden = traces(flag, openError)
                assertEquals("$flag, error $openError", unknown, hidden)
                assertTrue("the $flag file stays closed", engine.opened.none { FILM in it })
                assertTrue("the player has another file", FILM !in model.activePlayback.value?.castSource?.key.orEmpty())
            }
        }
    }

    @Test
    fun aRequestOf64KiBWithNamesOfManyBytesIsReadWhole() {
        val songs = JSONArray()
        while (requestBytes(track(FILM).put("queue", songs)) < 64_000) songs.put(track(SONG).put("title", "夜想曲 🎹 ".repeat(50)))
        val body = track(FILM).put("loadId", "load-1").put("queue", songs).put("queueIndex", 0)
        // The rest of the limit goes to the album name, one byte for each letter.
        body.put("album", "")
        body.put("album", "a".repeat(65_536 - requestBytes(body)))
        assertEquals(65_536, requestBytes(body))
        assertEquals(200, load(body).first)
        body.put("album", body.getString("album") + "a")
        assertEquals(400, load(body).first)
    }

    @Test
    fun aTitleThatDoesNotOpenIsNamedOnTheTvAndInTheState() {
        engine.openError = "no peers"
        load(film())
        pump { state().optString("loadState") == "failed" }
        assertEquals("failed", state().optString("loadState"))
        assertTrue(state().optString("loadError").isNotBlank())
        assertTrue(model.errorBanner.value.orEmpty().startsWith("Can’t play Harbour Light"))
        assertNull(model.activePlayback.value)
    }

    @Test
    fun aStopEndsALoadThatStillOpens() {
        engine.holdOpen = true
        load(film())
        pump { engine.opened.isNotEmpty() }
        assertEquals(1, engine.opened.size)
        command("stop")
        assertEquals("ended", state().optString("loadState"))
    }

    @Test
    fun nextAndPreviousWalkThePhonesQueue() {
        // The test has no native player, so each track fails to start; the queue stays usable after that.
        val songs = listOf(FILM, SONG).map { track(it) }
        val body = track(FILM).put("loadId", "load-1").put("queue", JSONArray(songs)).put("queueIndex", 0)
        load(body)
        pump { state().optString("loadState") == "failed" }
        assertEquals(listOf(link(FILM)), engine.opened.toList())

        command("nextTrack")
        pump { engine.opened.size == 2 && state().optString("loadState") == "failed" }
        assertEquals(listOf(link(FILM), link(SONG)), engine.opened.toList())
        command("nextTrack")
        settle()
        assertEquals("the queue ends here", 2, engine.opened.size)

        command("prevTrack")
        pump { engine.opened.size == 3 }
        assertEquals(link(FILM), engine.opened.last())
    }

    private fun film() = JSONObject()
        .put("streamUrl", "")
        .put("watchLink", link(FILM))
        .put("title", "Harbour Light")
        .put("mediaKind", "video")
        .put("loadId", "load-1")

    private fun track(blobs: String) = JSONObject()
        .put("watchLink", link(blobs))
        .put("title", "Song")
        .put("artist", "Band")
        .put("mediaKind", "music")

    private fun load(body: JSONObject) = http("POST", "/cast/load", body)

    private fun state(): JSONObject = http("GET", "/cast/state", null).second.getJSONObject("state")

    private fun capabilities(): List<String> =
        state().getJSONArray("capabilities").let { caps -> (0 until caps.length()).map(caps::getString) }

    // The TV applies a command on its main thread, which this test must run meanwhile.
    private fun command(action: String) {
        val call = Executors.newSingleThreadExecutor()
        val done = call.submit { http("POST", "/cast/command", JSONObject().put("action", action)) }
        pump { done.isDone }
        call.shutdown()
        assertTrue("the TV answers $action", done.isDone)
    }

    private fun request(method: String, path: String, body: JSONObject?): ByteArray {
        val bytes = body?.toString()?.toByteArray() ?: ByteArray(0)
        return "$method $path HTTP/1.1\r\nHost: tv\r\nContent-Length: ${bytes.size}\r\n\r\n".toByteArray() + bytes
    }

    private fun requestBytes(body: JSONObject) = request("POST", "/cast/load", body).size

    private fun http(method: String, path: String, body: JSONObject?): Pair<Int, JSONObject> =
        Socket(InetAddress.getByName("127.0.0.1"), server.listeningPort).use { socket ->
            socket.soTimeout = 10_000
            socket.getOutputStream().apply {
                write(request(method, path, body))
                flush()
            }
            val reply = socket.getInputStream().readBytes().decodeToString()
            reply.split(" ")[1].toInt() to JSONObject(reply.substringAfter("\r\n\r\n"))
        }

    private fun pump(until: () -> Boolean) {
        repeat(300) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20))
            if (until()) return
            Thread.sleep(10)
        }
    }

    private fun settle() = repeat(20) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20))
        Thread.sleep(10)
    }

    // As TvLateGlobalHitsTest: a worker made without its constructor, which would start the real engine.
    private fun workerOn(engine: EngineTransport): ReceiverWorker {
        val unsafeField = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = unsafeField.get(null)
        val worker = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
            .invoke(unsafe, ReceiverWorker::class.java) as ReceiverWorker
        fun set(name: String, value: Any) =
            ReceiverWorker::class.java.getDeclaredField(name).apply { isAccessible = true }.set(worker, value)
        set("appContext", ctx)
        set("scope", CoroutineScope(SupervisorJob() + Dispatchers.Default))
        set("lifecycle", Executors.newSingleThreadExecutor().asCoroutineDispatcher())
        set("ready", CompletableDeferred<Any?>())
        set("session", ReceiverWorkletSession(storeDir = ctx.noBackupFilesDir, transport = engine, autoRead = true))
        // This worker is built without its constructor, and main has no such field.
        try { set("canWakeForCast", { false }) } catch (_: NoSuchFieldException) {}
        return worker
    }
}
