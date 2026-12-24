package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.ControlReq
import com.peartube.shared.ControlRes
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.PearTubeIpcCommands
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Source search through AppModel against a fake engine speaking HRPC: YouTube answers in 50 ms, Soulseek holds its
 * answer for 20 s (the test releases it once it has checked the screen). The YouTube rows must reach
 * `sourceSearch` within a second while Soulseek still searches, and the list at the end must be the `done` summary's.
 */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class SourceSearchStreamTest {
    private val youtubeRows = JSONArray()
        .put(JSONObject().put("source", "youtube").put("videoId", "weeds000001").put("title", "Weeds").put("duration", 1800))
        .put(JSONObject().put("source", "youtube").put("videoId", "weeds000002").put("title", "Weeds S01E01").put("duration", 1700))
    private val soulseekRows = JSONArray()
        .put(
            JSONObject().put("source", "soulseek").put("username", "peer1").put("folder", "Music\\Weeds OST (2005)")
                .put("files", JSONArray().put("01 - Little Boxes.flac")),
        )

    private fun part(source: String, rows: JSONArray) =
        JSONObject().put("source", source).put("results", rows).put("truncated", false)

    private val done = JSONObject()
        .put("query", "weeds")
        .put("sources", JSONArray().put("soulseek").put("youtube"))
        .put("results", JSONArray().apply {
            for (i in 0 until soulseekRows.length()) put(soulseekRows.get(i))
            for (i in 0 until youtubeRows.length()) put(youtubeRows.get(i))
        })
        .put("bySource", JSONObject().put("soulseek", 1).put("youtube", 2))
        .put("truncated", JSONObject().put("soulseek", false).put("youtube", false))
        .put("errors", JSONArray())

    @Test
    fun youtubeRowsShowWithinASecondWhileSoulseekStillSearches() {
        val slowGate = CompletableDeferred<Unit>()
        val engine = FakeEngine { emit ->
            delay(50)
            emit(JSONObject().put("event", "source").put("data", part("youtube", youtubeRows)))
            withTimeoutOrNull(20_000) { slowGate.await() }
            emit(JSONObject().put("event", "source").put("data", part("soulseek", soulseekRows)))
            emit(JSONObject().put("event", "done").put("data", done))
        }
        val model = AppModel(RuntimeEnvironment.getApplication())
        try {
            ActiveEngineBridge.set(engine.bridge)
            val start = System.nanoTime()
            model.searchSources("weeds", linkedSetOf(SearchSource.Soulseek, SearchSource.YouTube))
            awaitMain("YouTube rows reach the search state", 1_000) {
                model.sourceSearch.value.result.youtube.isNotEmpty()
            }
            val firstMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
            println("source search: first rows in $firstMs ms")
            val early = model.sourceSearch.value
            assertEquals(listOf("Weeds", "Weeds S01E01"), early.result.youtube.map { it.title })
            assertTrue("Soulseek has not answered yet", early.result.soulseek.isEmpty())
            assertTrue("still searching while Soulseek is out", early.busy)

            slowGate.complete(Unit)
            awaitMain("the search ends", 5_000) { !model.sourceSearch.value.busy }
            val end = model.sourceSearch.value
            assertNull(end.error)
            assertEquals("the list at the end is the done summary", SourceSearchResult.from(done), end.result)
        } finally {
            ActiveEngineBridge.clearIf(engine.bridge)
            engine.close()
            shutDown(model)
        }
    }

    /** A source the engine gave up on (its per-source deadline) ends its wait with an error; done adds no row twice. */
    @Test
    fun aSourcePastItsDeadlineStopsWaitingAndDoneAddsNoRowTwice() {
        val timeout = JSONObject().put("source", "soulseek").put("status", 504).put("message", "No answer in 30 s")
        val summary = JSONObject(done.toString())
            .put("results", youtubeRows)
            .put("bySource", JSONObject().put("soulseek", 0).put("youtube", 2))
            .put("errors", JSONArray().put(timeout))
        val doneGate = CompletableDeferred<Unit>()
        val engine = FakeEngine { emit ->
            emit(JSONObject().put("event", "source").put("data", part("youtube", youtubeRows)))
            emit(JSONObject().put("event", "source").put("data", part("soulseek", JSONArray()).put("error", timeout)))
            withTimeoutOrNull(20_000) { doneGate.await() }
            emit(JSONObject().put("event", "done").put("data", summary))
        }
        val model = AppModel(RuntimeEnvironment.getApplication())
        try {
            ActiveEngineBridge.set(engine.bridge)
            model.searchSources("weeds", linkedSetOf(SearchSource.Soulseek, SearchSource.YouTube))
            awaitMain("Soulseek's deadline error shows before the summary", 1_000) {
                model.sourceSearch.value.result.errors["soulseek"] == "No answer in 30 s"
            }
            assertEquals(2, model.sourceSearch.value.result.youtube.size)

            doneGate.complete(Unit)
            awaitMain("the search ends", 5_000) { !model.sourceSearch.value.busy }
            val end = model.sourceSearch.value
            assertEquals("done adds no row twice", 2, end.result.youtube.size)
            assertEquals(SourceSearchResult.from(summary), end.result)
        } finally {
            ActiveEngineBridge.clearIf(engine.bridge)
            engine.close()
            shutDown(model)
        }
    }

    /** A search replaced by one that asks no source writes nothing more: its late rows never cover the new state. */
    @Test
    fun aReplacedSearchWritesNoLateRows() {
        val slowGate = CompletableDeferred<Unit>()
        val engine = FakeEngine { emit ->
            emit(JSONObject().put("event", "source").put("data", part("youtube", youtubeRows)))
            withTimeoutOrNull(20_000) { slowGate.await() }
            emit(JSONObject().put("event", "source").put("data", part("soulseek", soulseekRows)))
            emit(JSONObject().put("event", "done").put("data", done))
        }
        val model = AppModel(RuntimeEnvironment.getApplication())
        try {
            ActiveEngineBridge.set(engine.bridge)
            model.searchSources("weeds", linkedSetOf(SearchSource.Soulseek, SearchSource.YouTube))
            awaitMain("the first search shows its YouTube rows", 1_000) {
                model.sourceSearch.value.result.youtube.isNotEmpty()
            }
            model.searchSources("lost", emptySet())
            val replaced = model.sourceSearch.value
            assertEquals("lost", replaced.query)
            slowGate.complete(Unit)
            runMain(500)
            assertEquals("the replaced search's rows never land", replaced, model.sourceSearch.value)
        } finally {
            ActiveEngineBridge.clearIf(engine.bridge)
            engine.close()
            shutDown(model)
        }
    }

    /**
     * Without the HRPC bridge the search is one blocking HTTP request, which a cancel cannot interrupt. Search A
     * ("weeds") is held by the peer; search B ("lost") answers at once; then A's answer arrives. The list must stay
     * B's: A's late answer never covers it.
     */
    @Test
    fun overHttpAReplacedSearchsLateAnswerNeverCoversTheNewOne() {
        val aAsked = CountDownLatch(1)
        val releaseA = CountDownLatch(1)
        val aAnswered = CountDownLatch(1)
        val lostRows = JSONArray()
            .put(JSONObject().put("source", "youtube").put("videoId", "lost0000001").put("title", "Lost").put("duration", 2600))
        fun summary(query: String, sources: List<String>, rows: JSONArray) = JSONObject()
            .put("query", query)
            .put("sources", JSONArray(sources))
            .put("results", rows)
            .put("errors", JSONArray())
        val weedsRows = JSONArray().apply {
            for (i in 0 until soulseekRows.length()) put(soulseekRows.get(i))
            for (i in 0 until youtubeRows.length()) put(youtubeRows.get(i))
        }
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val serving = thread(isDaemon = true) {
            while (true) {
                val client = try { server.accept() } catch (_: SocketException) { break }
                thread(isDaemon = true) {
                    try {
                        client.use {
                            val (path, body) = readRequest(it)
                            val query = runCatching { JSONObject(body).optString("query") }.getOrDefault("")
                            val reply = when {
                                path != "/v1/search/sources" -> JSONObject()
                                query == "weeds" -> {
                                    aAsked.countDown()
                                    releaseA.await(20, TimeUnit.SECONDS)
                                    summary("weeds", listOf("soulseek", "youtube"), weedsRows)
                                }
                                else -> summary(query, listOf("youtube"), lostRows)
                            }
                            val bytes = reply.toString().toByteArray()
                            it.getOutputStream().apply {
                                write(
                                    ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                                        "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n").toByteArray() + bytes,
                                )
                                flush()
                            }
                            if (query == "weeds") aAnswered.countDown()
                        }
                    } catch (_: IOException) {}
                }
            }
        }
        val model = AppModel(RuntimeEnvironment.getApplication())
        try {
            val apiUrl = "http://127.0.0.1:${server.localPort}"
            // The engine runs at this address already: skip the start-up loads that a new apiUrl runs.
            model.javaClass.getDeclaredField("lastLoadedApiUrl").apply { isAccessible = true }.set(model, apiUrl)
            model.status.value = Status.from(JSONObject().put("apiUrl", apiUrl))
            model.searchSources("weeds", linkedSetOf(SearchSource.Soulseek, SearchSource.YouTube))
            assertTrue("the peer holds search A", aAsked.await(5, TimeUnit.SECONDS))
            model.searchSources("lost", linkedSetOf(SearchSource.YouTube))
            awaitMain("search B answers", 5_000) {
                model.sourceSearch.value.let { it.query == "lost" && !it.busy && it.result.youtube.isNotEmpty() }
            }
            val shown = model.sourceSearch.value
            releaseA.countDown()
            assertTrue("the peer answers search A", aAnswered.await(5, TimeUnit.SECONDS))
            runMain(1_000)
            val end = model.sourceSearch.value
            assertEquals("search A's late answer never covers search B", shown, end)
            assertEquals("lost", end.query)
            assertTrue(end.result.soulseek.isEmpty())
            assertEquals(listOf("lost0000001"), end.result.youtube.map { it.videoId })
        } finally {
            releaseA.countDown()
            server.close()
            serving.join(3_000)
            shutDown(model)
        }
    }

    // Reads one HTTP request: its path and its body (by Content-Length).
    private fun readRequest(socket: Socket): Pair<String, String> {
        val input = socket.getInputStream().buffered()
        fun line(): String {
            val sb = StringBuilder()
            while (true) {
                val c = input.read()
                if (c < 0 || c == '\n'.code) break
                if (c != '\r'.code) sb.append(c.toChar())
            }
            return sb.toString()
        }
        val path = line().split(' ').getOrElse(1) { "" }.substringBefore('?')
        var length = 0
        while (true) {
            val h = line()
            if (h.isEmpty()) break
            if (h.startsWith("content-length:", ignoreCase = true)) length = h.substringAfter(':').trim().toInt()
        }
        val body = ByteArray(length)
        var read = 0
        while (read < length) {
            val n = input.read(body, read, length - read)
            if (n < 0) break
            read += n
        }
        return path to String(body, Charsets.UTF_8)
    }

    /** An engine over HRPC: `search.sources` streams what [script] emits, any other call answers `{}`. */
    private class FakeEngine(private val script: suspend (emit: suspend (JSONObject) -> Unit) -> Unit) {
        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        private val client = CompletableDeferred<(ByteArray) -> Unit>()
        private val stop = CompletableDeferred<Unit>()

        val bridge = EngineBridge(
            transport = object : EngineTransport {
                override val supportsBinaryRpc: Boolean = true

                override suspend fun sendBytes(data: ByteArray) {
                    val dec = CompactDecoder(data, 4, data.size)
                    if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                    val id = dec.uint()
                    val cmd = dec.uint()
                    dec.uint() // stream
                    val body = dec.buffer()
                    val deliver = client.await()
                    when (cmd) {
                        PearTubeIpcCommands.CONTROL_STREAM -> {
                            if (ControlReq.decode(body).method != "search.sources") return
                            scope.launch {
                                deliver(streamOpen(id))
                                script { frame -> deliver(streamChunk(id, frame.toString().toByteArray())) }
                                deliver(streamEnd(id))
                            }
                        }
                        PearTubeIpcCommands.CONTROL_CALL -> deliver(response(id, ControlRes("{}").encode()))
                    }
                }

                override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                    client.complete(onBytes)
                    stop.await()
                }
            },
            onEvent = { _, _ -> },
        )

        init {
            scope.launch { bridge.read() }
        }

        fun close() {
            stop.complete(Unit)
            scope.cancel()
        }

        private fun response(id: Long, data: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + data.size)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(0L)
            enc.buffer(data)
            return BareRpcWire.frame(enc.toByteArray())
        }

        private fun streamOpen(id: Long): ByteArray {
            val enc = CompactEncoder(16)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(BareRpcWire.STREAM_OPEN)
            return BareRpcWire.frame(enc.toByteArray())
        }

        private fun streamChunk(id: Long, chunk: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + chunk.size)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
            enc.buffer(chunk)
            return BareRpcWire.frame(enc.toByteArray())
        }

        private fun streamEnd(id: Long): ByteArray {
            val enc = CompactEncoder(16)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_END)
            return BareRpcWire.frame(enc.toByteArray())
        }
    }

    // Runs the main looper for `ms`, so any work posted to Main meanwhile runs.
    private fun runMain(ms: Long) {
        val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(ms)
        while (System.nanoTime() < end) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
    }

    // Runs the main looper until `cond` holds or `ms` pass, so work resumed on Main runs.
    private fun awaitMain(label: String, ms: Long, cond: () -> Boolean) {
        val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(ms)
        while (!cond() && System.nanoTime() < end) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        assertTrue(label, cond())
    }

    // As LanTvDiscoveryModelTest: ends the scopes and the worklet thread AppModel, Worker and EngineBridge own.
    private fun shutDown(model: AppModel) {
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
