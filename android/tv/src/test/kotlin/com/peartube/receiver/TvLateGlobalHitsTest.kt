package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.requestFocus
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.peartube.app.Settings
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

// An engine that answers every call; `searchGlobal` returns `late` only to a cached read for `lateFor`, as a relay
// that answered after that search returned would. `hold` keeps a search's answer back until it completes.
private class LateHitEngine(var apiUrl: String? = null) : EngineTransport {
    val searches = mutableListOf<JSONObject>()
    val methods = java.util.concurrent.CopyOnWriteArrayList<String>()
    var late = JSONArray()
    var lateFor = "harbour light"
    var hold: CompletableDeferred<Unit>? = null
    var onCachedRead: () -> Unit = {}
    var mute = false // a cached read gets no answer at all
    var library: CompletableDeferred<Boolean>? = null // the library read answers once this ends: true with a list, false with an error
    val awake = MutableStateFlow(true)
    private val incoming = Channel<String>(Channel.UNLIMITED)
    private val later = CoroutineScope(Dispatchers.Default)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val id = req.getInt("id")
        val params = req.optJSONObject("params") ?: JSONObject()
        methods += req.getString("method")
        val result: Any = when (req.getString("method")) {
            "searchGlobal" -> {
                searches += params
                val gate = hold
                when {
                    params.optBoolean("cached") && mute -> return
                    params.optBoolean("cached") ->
                        (if (params.optString("query") == lateFor) late else JSONArray()).also { onCachedRead() }
                    gate != null -> {
                        later.launch { gate.await(); reply(id, JSONArray()) }
                        return
                    }
                    else -> JSONArray()
                }
            }
            "search" -> {
                val gate = library ?: return reply(id, JSONArray())
                later.launch {
                    if (gate.await()) reply(id, JSONArray())
                    else incoming.trySend(JSONObject().put("id", id).put("error", "no answer").toString())
                }
                return
            }
            "status" -> JSONObject().apply { apiUrl?.let { put("apiUrl", it) } }
            else -> JSONObject()
        }
        reply(id, result)
    }

    private fun reply(id: Int, result: Any) {
        incoming.trySend(JSONObject().put("id", id).put("result", result).toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    fun emitUpdate() = emit("update")

    fun emit(event: String) {
        incoming.trySend(JSONObject().put("event", event).toString())
    }

    override fun suspend() {}

    override fun resume() {}
}

// The engine's HTTP API, answering the sources picker's search with its own words and no PearTube hits; `gate` holds
// that answer back.
private class PickerApi : AutoCloseable {
    @Volatile var gate = CountDownLatch(0)
    @Volatile var searches = 0
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val pool = Executors.newCachedThreadPool()
    val url = "http://127.0.0.1:${server.localPort}"

    init {
        pool.execute {
            while (!server.isClosed) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                pool.execute { answer(socket) }
            }
        }
    }

    private fun answer(socket: Socket) = socket.use {
        val input = it.getInputStream().bufferedReader(Charsets.UTF_8)
        val path = input.readLine()?.split(' ')?.getOrNull(1).orEmpty()
        var length = 0
        while (true) {
            val header = input.readLine() ?: break
            if (header.isEmpty()) break
            if (header.startsWith("Content-Length:", ignoreCase = true)) length = header.substringAfter(':').trim().toInt()
        }
        val request = String(CharArray(length) { input.read().toChar() })
        val search = path == "/v1/external/search"
        if (search) {
            searches++
            gate.await(20, TimeUnit.SECONDS)
        }
        val body = when {
            search -> JSONObject()
                .put("query", JSONObject(request).optString("query").ifEmpty { "harbour light" })
                .put("peartube", JSONObject().put("library", JSONArray()).put("global", JSONArray()))
                .put("candidates", JSONArray())
            path == "/v1/external/play" ->
                JSONObject().put("error", "No streams found on PearTube or configured external indexers")
            else -> JSONObject()
        }
        val bytes = body.toString().toByteArray(Charsets.UTF_8)
        val head = "HTTP/1.1 ${if (search) "200 OK" else "404 Not Found"}\r\nContent-Type: application/json\r\n" +
            "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        it.getOutputStream().apply { write(head.toByteArray(Charsets.US_ASCII)); write(bytes); flush() }
    }

    override fun close() {
        server.close()
        pool.shutdownNow()
    }
}

private fun hit(key: String) = JSONObject()
    .put("key", key)
    .put("id", "clip:aaaaaaaaaaaa")
    .put("title", "Harbour Light")
    .put("size", 5000)
    .put("relays", 1)
    .put("magnetUrl", "peartube://watch/aa")

private val HARBOUR = JSONArray().put(hit("search/aa:0:10:0:5000"))

// One blob holding the same video twice, in two byte ranges.
private val TWIN = JSONArray().put(hit("search/aa:0:10:0:5000")).put(hit("search/aa:10:10:5000:5000"))

// A ReceiverWorker whose engine is `engine`. It is made without running its constructor, which would start the worklet.
private fun workerOn(ctx: Context, engine: LateHitEngine): ReceiverWorker {
    val unsafeField = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
    val unsafe = unsafeField.get(null)
    val allocate = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
    val worker = allocate.invoke(unsafe, ReceiverWorker::class.java) as ReceiverWorker
    fun set(name: String, value: Any) =
        ReceiverWorker::class.java.getDeclaredField(name).apply { isAccessible = true }.set(worker, value)
    set("appContext", ctx)
    set("scope", CoroutineScope(SupervisorJob() + Dispatchers.Default))
    set("lifecycle", Executors.newSingleThreadExecutor().asCoroutineDispatcher())
    set("ready", CompletableDeferred<Any?>())
    set("session", ReceiverWorkletSession(storeDir = ctx.noBackupFilesDir, transport = engine, autoRead = true, available = engine.awake))
    return worker
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvLateGlobalHitsTest {

    @get:Rule
    val rule = createEmptyComposeRule()

    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()

    private fun pump(until: () -> Boolean) {
        repeat(400) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            if (until()) return
            Thread.sleep(10)
        }
    }

    private fun settle() = repeat(20) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
        Thread.sleep(10)
    }

    private fun searchOnScreen(engine: LateHitEngine): TvModel {
        val model = TvModel(ctx, workerOn(ctx, engine))
        model.updateSearchQuery("harbour light")
        pump { model.globalSearch.value.let { it.query == "harbour light" && !it.busy && engine.searches.isNotEmpty() } }
        assertEquals(emptyList<String>(), model.globalSearch.value.rows.map { it.title })
        return model
    }

    private fun pickerOnScreen(engine: LateHitEngine, api: PickerApi, privately: Boolean = false): TvModel {
        engine.apiUrl = api.url
        val model = TvModel(ctx, workerOn(ctx, engine))
        // An update makes the TV read the engine's status, which names the API.
        engine.emitUpdate()
        pump { model.apiUrl.value != null }
        assertEquals(api.url, model.apiUrl.value)
        if (privately) {
            // The setting alone: changing it through the model also restarts the engine.
            val field = TvModel::class.java.getDeclaredField("_settings").apply { isAccessible = true }
            @Suppress("UNCHECKED_CAST")
            (field.get(model) as MutableStateFlow<Settings>).update { it.copy(privateRouting = true) }
        }
        model.openSourcesPicker(query = "harbour light")
        pump { api.searches > 0 }
        assertEquals(1, api.searches)
        return model
    }

    private fun pickerTitles(model: TvModel) =
        model.externalSearchState.value.result?.peartube?.global.orEmpty().map { it.title }

    @Test
    fun trafficReadsTheLibraryOnlyEvery30Seconds() {
        val engine = LateHitEngine()
        val model = TvModel(ctx, workerOn(ctx, engine))
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(31))
        fun methodsAfter(event: String): List<String> {
            settle()
            engine.methods.clear()
            engine.emit(event)
            settle()
            return engine.methods.toList()
        }
        assertEquals("an update", 1, methodsAfter("update").count { it == "search" })
        assertEquals("speeds alone ask for nothing", emptyList<String>(), methodsAfter("traffic"))
        assertEquals("an update still reads the library", 1, methodsAfter("update").count { it == "search" })

        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(31))
        assertEquals("the 30 s read", 1, methodsAfter("traffic").count { it == "search" })
        assertEquals(false, model.libraryLoad.value.failed)

        engine.library = CompletableDeferred(false)
        methodsAfter("update")
        assertEquals(true, model.libraryLoad.value.failed)
        val slow = CompletableDeferred<Boolean>()
        engine.library = slow
        assertEquals("a failed read is tried again at once", 1, methodsAfter("traffic").count { it == "search" })
        assertEquals("the retry that runs is left to finish", emptyList<String>(), methodsAfter("traffic"))
        slow.complete(true)
        settle()
        assertEquals(false, model.libraryLoad.value.failed)
    }

    @Test
    fun aRelayHitThatArrivesAfterTheSearchReturnedIsShown() {
        val engine = LateHitEngine()
        val model = searchOnScreen(engine)

        engine.late = HARBOUR
        engine.emitUpdate()
        pump { model.globalSearch.value.rows.isNotEmpty() }

        assertEquals(listOf("Harbour Light"), model.globalSearch.value.rows.map { it.title })
        // The update read the engine's rows in hand: the relays were asked once, by the search itself.
        assertEquals(1, engine.searches.count { !it.optBoolean("cached") })
    }

    @Test
    fun aRelayHitThatArrivesWhileTheSearchIsBusyIsShownWhenItCompletes() {
        val engine = LateHitEngine()
        val answer = CompletableDeferred<Unit>()
        engine.hold = answer
        val model = TvModel(ctx, workerOn(ctx, engine))
        model.updateSearchQuery("harbour light")
        pump { model.globalSearch.value.busy && engine.searches.isNotEmpty() }

        // One update, while the search is still waiting for its answer.
        engine.late = HARBOUR
        engine.emitUpdate()
        settle()
        answer.complete(Unit)
        pump { model.globalSearch.value.rows.isNotEmpty() }

        assertEquals(listOf("Harbour Light"), model.globalSearch.value.rows.map { it.title })
        assertEquals(1, engine.searches.count { !it.optBoolean("cached") })
    }

    @Test
    fun aLateHitForASearchTheUserLeftIsNotShown() {
        val engine = LateHitEngine()
        val model = searchOnScreen(engine)

        engine.late = HARBOUR
        var reads = 0
        // The user clears the search while the engine reads the late hit.
        engine.onCachedRead = {
            reads++
            model.updateSearchQuery("")
        }
        engine.emitUpdate()
        pump { reads > 0 }
        settle()

        assertEquals("", model.globalSearch.value.query)
        assertEquals(emptyList<String>(), model.globalSearch.value.rows.map { it.title })
    }

    @Test
    fun aLateHitForTheOldWordsIsNotShownUnderNewOnes() {
        val engine = LateHitEngine()
        val model = searchOnScreen(engine)
        val shown = mutableListOf<String>()
        val watch = CoroutineScope(Dispatchers.Default)
        watch.launch {
            model.globalSearch.collect { gs -> synchronized(shown) { gs.rows.forEach { shown += it.title } } }
        }

        engine.late = HARBOUR
        var reads = 0
        // The user types more words while the engine reads the late hit; the new search waits out its debounce.
        engine.onCachedRead = {
            engine.onCachedRead = {}
            reads++
            model.updateSearchQuery("harbour lights")
        }
        engine.emitUpdate()
        pump { reads > 0 }
        pump { model.globalSearch.value.let { it.query == "harbour lights" && !it.busy } }
        settle()
        watch.cancel()

        assertEquals("harbour lights", model.searchQuery.value)
        assertEquals(emptyList<String>(), synchronized(shown) { shown.toList() })
    }

    @Test
    fun aRelayHitThatArrivesWhileThePickerIsBusyIsShownWhenItCompletes() {
        PickerApi().use { api ->
            api.gate = CountDownLatch(1)
            val engine = LateHitEngine()
            val model = pickerOnScreen(engine, api)

            // One update, while the providers are still searching.
            engine.late = HARBOUR
            engine.emitUpdate()
            settle()
            api.gate.countDown()
            pump { pickerTitles(model).isNotEmpty() }

            assertNull(model.externalSearchState.value.error)
            assertEquals(listOf("Harbour Light"), pickerTitles(model))
        }
    }

    // The sources picker on screen after its search came back empty.
    private fun emptyPicker(engine: LateHitEngine, api: PickerApi, privately: Boolean = false, check: (TvModel) -> Unit) {
        val model = pickerOnScreen(engine, api, privately)
        pump { !model.externalSearchState.value.busy }
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.setup().get().setContent { TvSourcesPickerOverlay(model = model) }
            rule.waitForIdle()
            check(model)
        } finally {
            controller.destroy()
        }
    }

    @Test
    fun anEmptyAnswerSaysStillLookingWhileRelaysCanAnswer() {
        PickerApi().use { api ->
            val engine = LateHitEngine()
            emptyPicker(engine, api) { model ->
                rule.onAllNodesWithText("No playable releases found").assertCountEquals(0)
                rule.onAllNodesWithText("Configure Providers").assertCountEquals(1)
                rule.onAllNodesWithText("Still looking for copies…").assertCountEquals(1)
                rule.onNodeWithText("Retry").performClick()
                pump { api.searches == 2 }
                assertEquals(2, api.searches)

                // A relay that connects late, with no update event to tell of its answer.
                engine.late = HARBOUR
                pump { pickerTitles(model).isNotEmpty() }
                rule.waitForIdle()
                rule.onAllNodesWithText("Harbour Light").assertCountEquals(1)
                rule.onAllNodesWithText("Still looking for copies…").assertCountEquals(0)
            }
        }
    }

    @Test
    fun aPlayWithoutAStreamSaysTheSearchGoesOn() {
        PickerApi().use { api ->
            val model = pickerOnScreen(LateHitEngine(), api)
            model.playCatalogOrImdb(query = "harbour light")
            pump { model.notice.value != null }
            assertEquals("No instant match; checking all sources…", model.notice.value)
            pump { api.searches == 2 }
            assertEquals(2, api.searches)
        }
    }

    // Moves the clock of the main thread to `seconds` after `start`; the reads of the engine run on other threads.
    private fun passTo(start: Long, seconds: Int) {
        while (SystemClock.elapsedRealtime() < start + seconds * 1000L) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
            Thread.sleep(5)
        }
        rule.waitForIdle()
    }

    @Test
    fun aHitIsShownForAsLongAsTheEngineLooks() {
        for (second in listOf(25, 59)) PickerApi().use { api ->
            val engine = LateHitEngine()
            emptyPicker(engine, api) { model ->
                val start = SystemClock.elapsedRealtime()
                passTo(start, second)
                rule.onAllNodesWithText("Still looking for copies…").assertCountEquals(1)
                engine.late = HARBOUR
                passTo(start, second + 2)
                assertEquals("a hit after $second s", listOf("Harbour Light"), pickerTitles(model))
            }
        }
    }

    @Test
    fun anEmptyAnswerIsFinalOnceTheLookupEnded() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        PickerApi().use { api ->
            emptyPicker(LateHitEngine(), api) {
                val start = SystemClock.elapsedRealtime()
                rule.mainClock.advanceTimeBy(200)
                rule.onNodeWithText("Retry").requestFocus()
                passTo(start, 58)
                rule.onAllNodesWithText("No playable releases found").assertCountEquals(0)
                passTo(start, 61)
                rule.onAllNodesWithText("Still looking for copies…").assertCountEquals(0)
                rule.onAllNodesWithText("No playable releases found").assertCountEquals(1)
                rule.onAllNodesWithText("Configure Providers").assertCountEquals(1)
                rule.onNodeWithText("Retry").assertIsFocused()
                assertEquals(1, api.searches)
            }
        }
    }

    @Test
    fun withPrivateRoutingAnEmptyAnswerIsFinalAtOnce() {
        PickerApi().use { api ->
            emptyPicker(LateHitEngine(), api, privately = true) {
                rule.onAllNodesWithText("Still looking for copies…").assertCountEquals(0)
                rule.onAllNodesWithText("No playable releases found").assertCountEquals(1)
            }
        }
    }

    @Test
    fun theRemoteKeepsAFocusedControlWhenTheEmptyViewLeaves() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        PickerApi().use { api ->
            val engine = LateHitEngine()
            emptyPicker(engine, api) { model ->
                // The picker first gives the focus to Close.
                rule.mainClock.advanceTimeBy(200)
                rule.onNodeWithText("Retry").requestFocus()
                rule.onNodeWithText("Retry").assertIsFocused()
                engine.late = HARBOUR
                pump { pickerTitles(model).isNotEmpty() }
                rule.mainClock.advanceTimeBy(200)
                rule.waitForIdle()
                rule.onNodeWithText("Play").assertIsFocused()
            }
        }
        PickerApi().use { api ->
            emptyPicker(LateHitEngine(), api) { model ->
                rule.mainClock.advanceTimeBy(200)
                rule.onNodeWithText("Retry").requestFocus()
                api.gate = CountDownLatch(1)
                rule.onNodeWithText("Retry").performClick()
                pump { model.externalSearchState.value.busy }
                rule.mainClock.advanceTimeBy(200)
                rule.onNodeWithText("Refresh").assertIsFocused()
                api.gate.countDown()
            }
        }
    }

    @Test
    fun anEngineThatDoesNotAnswerALateReadEndsTheWait() {
        PickerApi().use { api ->
            emptyPicker(LateHitEngine().apply { mute = true }, api) {
                passTo(SystemClock.elapsedRealtime(), 63)
                rule.onAllNodesWithText("Still looking for copies…").assertCountEquals(0)
                rule.onAllNodesWithText("No playable releases found").assertCountEquals(1)
            }
        }
    }

    // The engine ends its lookup when it is suspended.
    @Test
    fun aSearchCutOffByASuspendStartsAgain() {
        for (away in listOf(2, 63)) PickerApi().use { api ->
            val engine = LateHitEngine()
            emptyPicker(engine, api) { model ->
                engine.awake.value = false
                passTo(SystemClock.elapsedRealtime(), away)
                assertEquals(1, api.searches)
                engine.awake.value = true
                pump { api.searches == 2 && !model.externalSearchState.value.busy }
                assertEquals("searches after $away s away", 2, api.searches)
                rule.waitForIdle()
                rule.onAllNodesWithText("Still looking for copies…").assertCountEquals(1)
            }
        }
    }

    @Test
    fun aPickerOpenedRightAfterAResumeIsSearchedOnce() {
        PickerApi().use { api ->
            val engine = LateHitEngine()
            emptyPicker(engine, api) { model ->
                engine.awake.value = false
                shadowOf(Looper.getMainLooper()).idle()
                engine.awake.value = true
                shadowOf(Looper.getMainLooper()).idle()
                engine.lateFor = "quiet river"
                engine.late = HARBOUR
                model.openSourcesPicker(query = "quiet river")
                pump { pickerTitles(model).isNotEmpty() }
                passTo(SystemClock.elapsedRealtime(), 3)
                assertEquals("one search for each picker", 2, api.searches)
                assertEquals(listOf("Harbour Light"), pickerTitles(model))
            }
        }
    }

    // A cast from a phone closes the picker this way.
    @Test
    fun aPickerClosedByACastEndsItsWait() {
        PickerApi().use { api ->
            val engine = LateHitEngine()
            emptyPicker(engine, api) { model ->
                model.seedOverlayNavStateForTest(navState = TvNavState())
                passTo(SystemClock.elapsedRealtime(), 2)
                val reads = engine.searches.size
                passTo(SystemClock.elapsedRealtime(), 5)
                assertEquals(reads, engine.searches.size)
            }
        }
    }

    @Test
    fun leavingThePickerEndsItsWait() {
        PickerApi().use { api ->
            val engine = LateHitEngine()
            emptyPicker(engine, api) { model ->
                model.closeSourcesPicker()
                settle()
                val reads = engine.searches.size
                engine.late = HARBOUR
                passTo(SystemClock.elapsedRealtime(), 5)
                assertEquals(reads, engine.searches.size)
                assertEquals(TvExternalSearchState(), model.externalSearchState.value)
            }
        }
    }

    @Test
    fun twoCopiesOfOneVideoInABlobBothShowInThePicker() {
        PickerApi().use { api ->
            val engine = LateHitEngine()
            val model = pickerOnScreen(engine, api)
            pump { !model.externalSearchState.value.busy }
            assertNull(model.externalSearchState.value.error)

            engine.late = TWIN
            engine.emitUpdate()
            pump { pickerTitles(model).size == 2 }
            assertEquals(listOf("Harbour Light", "Harbour Light"), pickerTitles(model))

            val controller = Robolectric.buildActivity(ComponentActivity::class.java)
            try {
                val crash = runCatching {
                    controller.setup().get().setContent { TvSourcesPickerOverlay(model = model) }
                    rule.waitForIdle()
                }.exceptionOrNull()
                assertNull("the picker list failed to show both rows: $crash", crash)
                rule.onAllNodesWithText("Harbour Light").assertCountEquals(2)
            } finally {
                controller.destroy()
            }
        }
    }
}
