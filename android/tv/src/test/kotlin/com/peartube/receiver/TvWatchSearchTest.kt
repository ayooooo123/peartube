package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.unit.toSize
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Entry
import com.peartube.app.LibraryCatalog
import com.peartube.app.Settings
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.roundToInt

// An engine that names the HTTP API in its status and answers the library search with `entries`.
internal class WatchSearchEngine(private val apiUrl: String, private val entries: JSONArray) : EngineTransport {
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val result: Any = when (req.getString("method")) {
            "status" -> JSONObject().put("apiUrl", apiUrl)
            "search" -> entries
            "searchGlobal" -> JSONArray()
            else -> JSONObject()
        }
        incoming.trySend(JSONObject().put("id", req.getInt("id")).put("result", result).toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    fun emitUpdate() {
        incoming.trySend(JSONObject().put("event", "update").toString())
    }

    override fun suspend() {}

    override fun resume() {}
}

// The engine's HTTP API: `answer` gives the catalog search reply for a type and query, `other` the reply for any
// other path; a path `other` has no reply for is a 404.
internal class CatalogApi(
    private val answer: (type: String, query: String) -> JSONObject,
    private val other: (path: String) -> JSONObject? = { null },
) : AutoCloseable {
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val pool = Executors.newCachedThreadPool()
    val url = "http://127.0.0.1:${server.localPort}"

    init {
        pool.execute {
            while (!server.isClosed) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                pool.execute { runCatching { reply(socket) } }
            }
        }
    }

    private fun reply(socket: Socket) = socket.use {
        val input = it.getInputStream().bufferedReader(Charsets.UTF_8)
        val target = input.readLine()?.split(' ')?.getOrNull(1).orEmpty()
        var length = 0
        while (true) {
            val header = input.readLine() ?: break
            if (header.isEmpty()) break
            if (header.startsWith("Content-Length:", ignoreCase = true)) length = header.substringAfter(':').trim().toInt()
        }
        repeat(length) { input.read() }
        val catalog = target.startsWith("/v1/catalog/browse?")
        val params = target.substringAfter('?', "").split('&').associate { pair ->
            URLDecoder.decode(pair.substringBefore('='), "UTF-8") to URLDecoder.decode(pair.substringAfter('=', ""), "UTF-8")
        }
        val reply = if (catalog) answer(params["type"].orEmpty(), params["q"].orEmpty()) else other(target.substringBefore('?'))
        val body = (reply ?: JSONObject()).toString().toByteArray(Charsets.UTF_8)
        val head = "HTTP/1.1 ${if (reply != null) "200 OK" else "404 Not Found"}\r\nContent-Type: application/json\r\n" +
            "Content-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        it.getOutputStream().apply { write(head.toByteArray(Charsets.US_ASCII)); write(body); flush() }
    }

    override fun close() {
        server.close()
        pool.shutdownNow()
    }
}

// A ReceiverWorker whose engine is `engine`. It is made without running its constructor, which would start the worklet.
internal fun workerWith(ctx: Context, engine: EngineTransport): ReceiverWorker {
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
    set("session", ReceiverWorkletSession(storeDir = ctx.noBackupFilesDir, transport = engine, autoRead = true))
    return worker
}

private fun libraryEntry(imdb: String, title: String) = JSONObject()
    .put("key", "k-$imdb")
    .put("id", "imdb:$imdb")
    .put("title", title)
    .put("size", 100)
    .put("streamUrl", "")
    .put("sourceKind", "channel")

private fun catalogItem(imdb: String, title: String, year: Int, type: String = "movie", rating: String = "7.5") =
    JSONObject().put("imdbId", imdb).put("id", "imdb:$imdb").put("type", type).put("title", title)
        .put("year", year).put("rating", rating)

// Made-up library films. Several hold "the", which alone must not match a query with a meaningful word.
private val WATCH_LIBRARY = listOf(
    "tt9000001" to "Transformers: Dark of the Moon",
    "tt9000002" to "The Godfather",
    "tt9000003" to "The Matrix",
    "tt9000004" to "Back to the Future",
    "tt9000005" to "The Care Bears Movie",
    "tt9000006" to "The Italian Job",
    "tt9000007" to "The Lord of the Rings: The Return of the King",
    // A weaker library match for "the waltons": the exact catalog title must still come first.
    "tt9000008" to "The Waltons Homecoming",
)

// Made-up catalog answers, as a public catalog would give them for each query.
private val WATCH_CATALOG: Map<String, List<JSONObject>> = mapOf(
    "the waltons" to listOf(catalogItem("tt9100001", "The Waltons", 1972, "series", "7.9")),
    "the waltns" to listOf(catalogItem("tt9100001", "The Waltons", 1972, "series", "7.9")),
    "weeds" to listOf(catalogItem("tt9100002", "Weeds", 2005, "series", "7.9")),
    "the office" to listOf(catalogItem("tt9100003", "The Office", 2005, "series", "9.0")),
    "the bear" to listOf(catalogItem("tt9100005", "The Bear", 2022, "series", "8.5")),
    "it" to listOf(catalogItem("tt9100006", "It", 2017, "movie", "7.3")),
    "lord of the rings" to listOf(
        catalogItem("tt9100010", "The Lord of the Rings: The Fellowship of the Ring", 2001, "movie", "8.9"),
        catalogItem("tt9000007", "The Lord of the Rings: The Return of the King", 2003, "movie", "9.0"),
    ),
)

private val WALTONS_LIBRARY = listOf("tt9100001" to "The Waltons")

private const val CATALOG_SEARCHING = "Searching movies & TV…"
private const val CATALOG_NO_ANSWER = "Movies and shows search got no answer. Check the connection and retry."
private const val CATALOG_OFF = "Movies and shows search is off while 2-Hop Private routing or P2P-only metadata is on."

// The TV search screen with a library and a catalog that answers like the engine's catalog search would. The same
// query cases as the phone's Watch search: one list by relevance, and the catalog's state beside library matches.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TvWatchSearchTest {

    @get:Rule
    val rule = createEmptyComposeRule()

    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()

    private fun pump(until: () -> Boolean) {
        repeat(800) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            if (until()) return
            Thread.sleep(10)
        }
    }

    private fun withSearchScreen(
        library: List<Pair<String, String>>,
        answer: (type: String, query: String) -> JSONObject,
        other: (path: String) -> JSONObject? = { null },
        block: (TvModel, ComponentActivity) -> Unit,
    ) {
        // A saved channel makes the TV start as a linked TV, past the first-run screens.
        Settings(tracker = "a".repeat(64)).save(File(ctx.noBackupFilesDir, "cast"))
        val entries = JSONArray(library.map { (imdb, title) -> libraryEntry(imdb, title) })
        CatalogApi(answer, other).use { api ->
            val engine = WatchSearchEngine(api.url, entries)
            val model = TvModel(ctx, workerWith(ctx, engine))
            // An update makes the TV read the engine's status, which names the API.
            engine.emitUpdate()
            pump { model.apiUrl.value != null }
            // The library this test searches, whether or not the update's own library read has landed yet.
            @Suppress("UNCHECKED_CAST")
            val catalog = TvModel::class.java.getDeclaredField("_catalog").apply { isAccessible = true }
                .get(model) as MutableStateFlow<LibraryCatalog>
            catalog.value = LibraryCatalog.build(List(entries.length()) { Entry.from(entries.getJSONObject(it)) })
            model.selectTab(TvTab.Search)
            val controller = Robolectric.buildActivity(ComponentActivity::class.java)
            try {
                val activity = controller.setup().get()
                activity.setContent { TvRootScreen(model = model) }
                rule.waitForIdle()
                block(model, activity)
            } finally {
                controller.destroy()
            }
        }
    }

    private fun search(model: TvModel, query: String) {
        model.updateSearchQuery(query)
        pump { model.catalogSearch.value.let { it.query == query && !it.busy } }
        rule.waitForIdle()
    }

    // Unclipped: a card scrolled past the screen edge keeps its place instead of collapsing to an empty box at 0,0.
    private fun bounds(title: String): Rect? =
        rule.onAllNodes(hasText(title), useUnmergedTree = true).fetchSemanticsNodes()
            .map { Rect(it.positionInRoot, it.size.toSize()) }.minByOrNull { it.top }

    // Reading order on the TV screen: rows from the top, then cards from the left.
    private fun first(titles: Collection<String>): String? = titles.mapNotNull { t -> bounds(t)?.let { t to it } }
        .minWithOrNull(compareBy({ (it.second.top / 60f).roundToInt() }, { it.second.left }))?.first

    private fun shown(text: String) =
        rule.onAllNodes(hasText(text), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    private fun shot(activity: ComponentActivity, name: String) {
        val dir = System.getenv("PEARTUBE_WATCH_SEARCH_SHOTS") ?: return
        rule.waitForIdle()
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File(dir).apply { mkdirs() }.resolve("tv-$name.png").outputStream().use {
            assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
        image.recycle()
    }

    private fun answerWatchCatalog(type: String, query: String): JSONObject =
        JSONObject().put("items", JSONArray(WATCH_CATALOG[query].orEmpty().filter { it.getString("type") == type }))

    @Test
    fun searchRanksLibraryAndCatalogTitlesByRelevance() {
        val allLibrary = WATCH_LIBRARY.map { it.second }
        val notWaltons = allLibrary - "The Waltons Homecoming"
        // query to (titles one of which must come first, library titles that must not show)
        val cases = listOf(
            Triple("the waltons", setOf("The Waltons"), notWaltons),
            Triple("the waltns", setOf("The Waltons"), notWaltons),
            Triple("weeds", setOf("Weeds"), allLibrary),
            Triple("the office", setOf("The Office"), allLibrary),
            Triple("the bear", setOf("The Bear"), listOf("Transformers: Dark of the Moon", "The Godfather", "The Matrix")),
            Triple("it", setOf("It"), listOf("Transformers: Dark of the Moon", "The Godfather")),
            Triple(
                "lord of the rings",
                setOf("The Lord of the Rings: The Return of the King", "The Lord of the Rings: The Fellowship of the Ring"),
                listOf("The Matrix", "Transformers: Dark of the Moon"),
            ),
        )
        val failures = mutableListOf<String>()
        withSearchScreen(WATCH_LIBRARY, ::answerWatchCatalog) { model, activity ->
            for ((query, firsts, absent) in cases) {
                search(model, query)
                val candidates = allLibrary + WATCH_CATALOG[query].orEmpty().map { it.getString("title") }
                val top = first(candidates)
                if (top == null || top !in firsts) failures += "\"$query\": $top comes first, not one of $firsts"
                absent.filter(::shown).forEach { failures += "\"$query\" shows unrelated library title $it" }
                if (query == "the bear") shot(activity, "the-bear")
                if (query == "the waltons") shot(activity, "the-waltons")
            }
        }
        assertTrue(failures.joinToString("\n"), failures.isEmpty())
    }

    @Test
    fun searchShowsCatalogFailureBesideALibraryMatch() {
        withSearchScreen(WALTONS_LIBRARY, { _, _ -> JSONObject().put("error", "Catalog answered 500") }) { model, activity ->
            search(model, "waltons")
            assertTrue("the library copy shows", shown("The Waltons"))
            shot(activity, "catalog-failed-with-library-hit")
            assertTrue("the catalog failure shows beside the library match", shown("Catalog answered 500"))
        }
    }

    @Test
    fun searchShowsMetadataOffBesideALibraryMatch() {
        withSearchScreen(WALTONS_LIBRARY, { _, _ -> JSONObject().put("note", "Clearnet metadata disabled") }) { model, _ ->
            search(model, "waltons")
            assertTrue("the library copy shows", shown("The Waltons"))
            assertTrue("metadata being off shows beside the library match", shown(CATALOG_OFF))
        }
    }

    @Test
    fun searchShowsMoviesAtOnceWhileSeriesNeverAnswers() {
        val never = CountDownLatch(1)
        val answer = { type: String, _: String ->
            if (type == "series") never.await(30, TimeUnit.SECONDS)
            val items = if (type == "series") emptyList() else listOf(catalogItem("tt9100020", "Waltons Mountain", 1990))
            JSONObject().put("items", JSONArray(items))
        }
        try {
            withSearchScreen(emptyList(), answer) { model, _ ->
                model.updateSearchQuery("waltons mountain")
                // Well inside any limit: the movie answer must not wait for the series answer.
                val started = System.nanoTime()
                pump { model.catalogSearch.value.movies.isNotEmpty() || System.nanoTime() - started > 4_000_000_000L }
                rule.waitForIdle()
                assertTrue("movies must show while series has not answered", shown("Waltons Mountain"))
            }
        } finally {
            never.countDown()
        }
    }

    @Test
    fun searchStopsWaitingForASilentCatalogAndOffersRetry() {
        val never = CountDownLatch(1)
        val asked = AtomicInteger()
        val answer = { _: String, _: String ->
            asked.incrementAndGet()
            never.await(30, TimeUnit.SECONDS)
            JSONObject().put("items", JSONArray())
        }
        try {
            withSearchScreen(WALTONS_LIBRARY, answer) { model, activity ->
                // Where the model has a limit, shorten it; a model without one keeps searching.
                TvModel::class.java.declaredFields.firstOrNull { it.name == "catalogSearchLimitMs" }
                    ?.apply { isAccessible = true }?.setLong(model, 1_500)
                model.updateSearchQuery("waltons")
                val started = System.nanoTime()
                pump {
                    model.catalogSearch.value.let { it.query == "waltons" && !it.busy } ||
                        System.nanoTime() - started > 6_000_000_000L
                }
                rule.waitForIdle()
                assertTrue(
                    "a catalog that never answers must not keep the search running",
                    model.catalogSearch.value.let { it.query == "waltons" && !it.busy },
                )
                assertTrue("the library copy shows", shown("The Waltons"))
                assertTrue("no endless spinner", !shown(CATALOG_SEARCHING))
                shot(activity, "catalog-no-answer-with-library-hit")
                assertTrue("the no-answer message shows", shown(CATALOG_NO_ANSWER))
                val before = asked.get()
                rule.onNode(hasText("Retry") and hasClickAction(), useUnmergedTree = false).performClick()
                // The first requests are still open: Retry listens to them again instead of asking twice.
                val asking = System.nanoTime()
                pump { asked.get() > before || System.nanoTime() - asking > 2_000_000_000L }
                assertEquals("Retry while the catalog request is in flight sends no duplicate", before, asked.get())
            }
        } finally {
            never.countDown()
        }
    }

    @Test
    fun searchAllShowsStreamsWhileTheCatalogIsSilentAndKeepsItsLateAnswer() {
        val catalogGate = CountDownLatch(1)
        val streamsGate = CountDownLatch(1)
        val answer = { type: String, _: String ->
            catalogGate.await(30, TimeUnit.SECONDS)
            val items = if (type != "series") emptyList() else listOf(
                catalogItem("tt9100001", "The Waltons", 1972, "series", "7.9"),
            )
            JSONObject().put("items", JSONArray(items))
        }
        val other = { path: String ->
            when (path) {
                "/v1/discover/browse" -> JSONObject().put(
                    "items",
                    JSONArray().put(
                        JSONObject().put("source", "youtube").put("itemId", "wal7ons0001")
                            .put("title", "Waltons Mountain tour").put("url", "https://www.youtube.com/watch?v=wal7ons0001"),
                    ),
                )
                "/v1/external/search" -> {
                    // Held back so the search's last write comes after the catalog's late answer.
                    streamsGate.await(30, TimeUnit.SECONDS)
                    JSONObject().put(
                        "candidates",
                        JSONArray().put(JSONObject().put("id", "cand-1").put("title", "The Waltons S01 1080p")),
                    )
                }
                else -> null
            }
        }
        try {
            withSearchScreen(WALTONS_LIBRARY, answer, other) { model, _ ->
                TvModel::class.java.declaredFields.firstOrNull { it.name == "catalogSearchLimitMs" }
                    ?.apply { isAccessible = true }?.setLong(model, 1_500)
                model.submitSearch("waltons")
                val started = System.nanoTime()
                pump {
                    (model.searchExternalVideos.value.isNotEmpty() && !model.catalogSearch.value.busy) ||
                        System.nanoTime() - started > 6_000_000_000L
                }
                rule.waitForIdle()
                assertTrue("the catalog is still silent", catalogGate.count == 1L)
                assertTrue(
                    "stream videos are published while the catalog is silent",
                    model.searchExternalVideos.value.map { it.title } == listOf("Waltons Mountain tour"),
                )
                assertTrue("the running state clears", !model.catalogSearch.value.busy && !shown(CATALOG_SEARCHING))
                assertTrue("the library copy shows", shown("The Waltons"))
                assertTrue("the no-answer message shows", shown(CATALOG_NO_ANSWER))

                // The catalog answers late: its titles replace the message.
                catalogGate.countDown()
                val released = System.nanoTime()
                pump {
                    model.catalogSearch.value.series.isNotEmpty() || System.nanoTime() - released > 5_000_000_000L
                }
                assertEquals(listOf("The Waltons"), model.catalogSearch.value.series.map { it.title })

                // The streams answer last; the search's final write must keep the catalog's late answer.
                streamsGate.countDown()
                val finished = System.nanoTime()
                pump {
                    model.catalogSearch.value.externalCandidates.isNotEmpty() ||
                        System.nanoTime() - finished > 5_000_000_000L
                }
                rule.waitForIdle()
                val state = model.catalogSearch.value
                assertEquals(listOf("The Waltons S01 1080p"), state.externalCandidates.map { it.title })
                assertTrue("the streams search finished", !state.externalBusy)
                assertEquals("the late catalog answer survives the final write", listOf("The Waltons"), state.series.map { it.title })
                assertTrue("the running state stays clear", !state.busy)
                assertTrue("the no-answer message is gone", !shown(CATALOG_NO_ANSWER))
            }
        } finally {
            catalogGate.countDown()
            streamsGate.countDown()
        }
    }

    @Test
    fun searchShowsACatalogAnswerThatArrivesAfterTheLimit() {
        val late = CountDownLatch(1)
        val asked = AtomicInteger()
        val answer = { type: String, _: String ->
            asked.incrementAndGet()
            late.await(30, TimeUnit.SECONDS)
            val items = if (type != "series") emptyList() else listOf(
                catalogItem("tt9100001", "The Waltons", 1972, "series", "7.9"),
            )
            JSONObject().put("items", JSONArray(items))
        }
        try {
            withSearchScreen(emptyList(), answer) { model, _ ->
                TvModel::class.java.declaredFields.firstOrNull { it.name == "catalogSearchLimitMs" }
                    ?.apply { isAccessible = true }?.setLong(model, 1_000)
                model.updateSearchQuery("the waltons")
                val started = System.nanoTime()
                pump { shown(CATALOG_NO_ANSWER) || System.nanoTime() - started > 5_000_000_000L }
                assertTrue("past the limit the search says it got no answer", shown(CATALOG_NO_ANSWER))
                val sent = asked.get()
                late.countDown()
                // The search kept listening: the late answer shows and the message goes.
                val released = System.nanoTime()
                pump {
                    (model.catalogSearch.value.series.isNotEmpty() && !shown(CATALOG_NO_ANSWER)) ||
                        System.nanoTime() - released > 5_000_000_000L
                }
                assertTrue(
                    "an answer that arrives after the limit still shows",
                    model.catalogSearch.value.series.isNotEmpty() && !shown(CATALOG_NO_ANSWER) && shown("The Waltons"),
                )
                assertEquals("the late answer came from the first requests", sent, asked.get())
            }
        } finally {
            late.countDown()
        }
    }

    @Test
    fun searchShowsCatalogLoadingBesideALibraryMatchThenTheCatalogTitles() {
        val gate = CountDownLatch(1)
        val gated = AtomicBoolean(true)
        // A cold public catalog search round trip (about 100 to 220 ms measured); overridable for timing runs.
        val latencyMs = System.getenv("PEARTUBE_WATCH_CATALOG_LATENCY_MS")?.toLongOrNull() ?: 220L
        val answer = { type: String, _: String ->
            if (gated.get()) gate.await(10, TimeUnit.SECONDS) else Thread.sleep(latencyMs)
            val items = if (type != "series") emptyList() else listOf(
                catalogItem("tt9100001", "The Waltons", 1972, "series", "7.9"),
                catalogItem("tt9100013", "The Waltons Homecoming", 1971, "series", "7.4"),
            )
            JSONObject().put("items", JSONArray(items))
        }
        withSearchScreen(WALTONS_LIBRARY, answer) { model, activity ->
            try {
                model.updateSearchQuery("waltons")
                pump { model.catalogSearch.value.let { it.query == "waltons" && it.busy } }
                rule.waitForIdle()
                assertTrue("the library copy shows", shown("The Waltons"))
                shot(activity, "catalog-loading-with-library-hit")
                assertTrue("the catalog search shows as running beside the library match", shown(CATALOG_SEARCHING))
            } finally {
                gate.countDown()
            }
            pump { model.catalogSearch.value.let { it.query == "waltons" && !it.busy } }
            rule.waitForIdle()
            assertTrue("the catalog title arrives", shown("The Waltons Homecoming"))
            assertTrue("the running state clears", !shown(CATALOG_SEARCHING))

            // Time from typing a new query to its first catalog title on screen, with the catalog answering after
            // latencyMs. Harness wall time on the test machine, including the TV's typing debounce; not a device.
            gated.set(false)
            val started = System.nanoTime()
            model.updateSearchQuery("the waltons")
            pump {
                rule.waitForIdle()
                model.catalogSearch.value.let { it.query == "the waltons" && !it.busy } && shown("The Waltons Homecoming")
            }
            val elapsedMs = (System.nanoTime() - started) / 1_000_000
            println("tv watch-search timing: first catalog title after $elapsedMs ms (catalog latency $latencyMs ms)")
        }
    }
}
