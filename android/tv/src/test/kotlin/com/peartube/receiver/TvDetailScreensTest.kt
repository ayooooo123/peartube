package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.peartube.app.Settings
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.channels.Channel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger

private const val MOVIE = "tt9200001"
private const val SHOW = "tt9200002"

// Engine that never answers, as when its start hangs.
private class SilentEngine : EngineTransport {
    val calls = AtomicInteger()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        calls.incrementAndGet()
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    override fun suspend() {}

    override fun resume() {}
}

// The title pages, the search and the startup message, on the whole TV root with the keys of a remote.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w960dp-h540dp-land-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TvDetailScreensTest {
    @get:Rule
    val rule = createEmptyComposeRule()

    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()
    private val searches = AtomicInteger()

    @Before
    fun remote() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        // A saved channel makes the TV start as a linked TV, past the first-run screens.
        Settings(tracker = "a".repeat(64)).save(File(ctx.noBackupFilesDir, "cast"))
    }

    private fun pump(what: String, until: () -> Boolean) {
        repeat(600) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            if (until()) return
            Thread.sleep(10)
        }
        throw AssertionError("never happened: $what")
    }

    private fun title(id: String, name: String, type: String = "movie") =
        JSONObject().put("imdbId", id).put("id", "imdb:$id").put("type", type).put("title", name).put("year", 2011)

    private val similar = JSONArray(List(8) { title("tt93000%02d".format(it), "Similar ${it + 1}") })

    private fun withTv(detail: JSONObject = JSONObject(), block: (TvModel, ComponentActivity) -> Unit) {
        val answer = { type: String, words: String ->
            // Home loads its shelves from the same route, without words, for as long as the host needs.
            if (words.isNotEmpty()) searches.incrementAndGet()
            JSONObject().put(
                "items",
                if (type == "series") JSONArray() else JSONArray(List(9) { title("tt91000%02d".format(it), "Waltons ${it + 1}") }),
            )
        }
        val other = { path: String ->
            when {
                path.startsWith("/v1/catalog/title/") -> detail
                path.startsWith("/v1/catalog/similar/") -> JSONObject().put("items", similar)
                else -> null
            }
        }
        CatalogApi(answer, other).use { api ->
            val engine = WatchSearchEngine(api.url, JSONArray())
            val model = TvModel(ctx, workerWith(ctx, engine))
            engine.emitUpdate()
            pump("the engine names its API") { model.apiUrl.value != null }
            show(model) { block(model, it) }
        }
    }

    private fun show(model: TvModel, block: (ComponentActivity) -> Unit) {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            val activity = controller.setup().windowFocusChanged(true).get()
            activity.setContent { TvRootScreen(model = model) }
            rule.waitForIdle()
            block(activity)
        } finally {
            controller.destroy()
        }
    }

    // The screens place the focus after a short delay, which runs on Compose's clock and not on the looper's.
    private fun settle() {
        repeat(30) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            rule.mainClock.advanceTimeBy(50)
            rule.waitForIdle()
        }
    }

    private fun ComponentActivity.press(vararg codes: Int) = codes.forEach { code ->
        dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code))
        dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
        settle()
    }

    private fun focused(): String = rule.onAllNodes(isFocused()).fetchSemanticsNodes().joinToString(" | ") { node ->
        val said = node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text } +
            node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty() +
            listOfNotNull(node.config.getOrNull(SemanticsProperties.EditableText)?.let { "field: ${it.text}" })
        said.joinToString(" ").ifEmpty { "no text: ${node.config}" }
    }

    private fun shown(text: String, part: Boolean = false) =
        rule.onAllNodes(hasText(text, substring = part), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    private fun control(text: String) = rule.onNode(hasText(text, substring = true) and hasClickAction())

    private fun shot(activity: ComponentActivity, name: String) {
        val dir = System.getenv("TV_DETAIL_SHOTS") ?: return
        settle()
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File(dir).apply { mkdirs() }.resolve("$name.png").outputStream().use {
            assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
        image.recycle()
    }

    @Test
    fun searchComesBackWithItsWordsResultsAndCard() = withTv { model, activity ->
        model.selectTab(TvTab.Search)
        settle()
        shot(activity, "search-idle")
        model.updateSearchQuery("waltons")
        pump("results") { model.catalogSearch.value.let { it.query == "waltons" && !it.busy } }
        settle()
        val asked = searches.get()

        // Focus that enters a row goes to the card it was left on, or to the first: only the arrows reach the others.
        control("Waltons 3").performSemanticsAction(SemanticsActions.RequestFocus)
        settle()
        assertTrue("a new row opens on its first card: ${focused()}", "Waltons 1" in focused())
        activity.press(KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_RIGHT)
        shot(activity, "search-results")
        assertTrue("the remote is on the fourth card: ${focused()}", "Waltons 4" in focused())
        activity.press(KeyEvent.KEYCODE_DPAD_CENTER)
        assertTrue("OK opens the title", model.navState.value.currentRoute is TvRoute.TitleDetail)
        shot(activity, "detail-from-search")

        model.navigateBack()
        settle()
        assertEquals("waltons", model.searchQuery.value)
        assertTrue("the words show", shown("waltons"))
        assertTrue("the results show", shown("Waltons 1"))
        assertTrue("the focus is back on its card: ${focused()}", "Waltons 4" in focused())
        assertEquals("coming back asks nothing again", asked, searches.get())
    }

    @Test
    fun aStalledStartKeepsTheWordsAndOffersTryAgainAndAccount() {
        val engine = SilentEngine()
        val model = TvModel(ctx, workerWith(ctx, engine))
        model.selectTab(TvTab.Search)
        model.engineStart.begin()
        show(model) { activity ->
            assertTrue("Starting shows at once", shown("Starting"))
            shot(activity, "search-starting")
            model.updateSearchQuery("my film")
            pump("the start message") { model.engineStart.state.value.phase == TvStartPhase.Slow }
            settle()
            assertTrue(shown("PearTube didn’t finish starting"))
            assertTrue(shown("Account"))
            assertTrue("the words stay", shown("my film"))
            assertFalse("no engine text", shown("not started", part = true))
            shot(activity, "search-start-slow")

            val calls = engine.calls.get()
            control("Try again").performSemanticsAction(SemanticsActions.OnClick)
            settle()
            assertTrue(shown("Trying again"))
            assertEquals("the start that runs goes on; nothing else is asked", calls, engine.calls.get())
            assertTrue("the words stay", shown("my film"))
            assertEquals("my film", model.searchQuery.value)
            shot(activity, "search-start-again")
        }
    }

    @Test
    fun aMovieWithoutTheOptionalFactsShowsNoTraceOfThem() = withTv(
        title(MOVIE, "Plain Film").put("description", "What happens.").put("runtime", "100 min"),
    ) { model, activity ->
        model.openTitleDetail(MOVIE, "movie", "Plain Film")
        pump("the title") { model.titleDetailState.value.let { it.detail != null && it.similar.isNotEmpty() } }
        settle()
        assertTrue("the focus starts on Play: ${focused()}", "Play" in focused())
        shot(activity, "movie-plain")
        activity.press(KeyEvent.KEYCODE_DPAD_DOWN)
        activity.press(KeyEvent.KEYCODE_DPAD_DOWN)
        assertTrue("down reaches the similar titles: ${focused()}", "Similar 1" in focused())
        shot(activity, "movie-plain-more")
        for (word in listOf("Writer", "Awards", "Country", "Trailer", "Director", "Cast", "null", "N/A")) {
            assertFalse("$word shows without a value", shown(word, part = true))
        }
    }

    @Test
    fun aMovieShowsTheFactsThatItHas() = withTv(
        title(MOVIE, "Rich Film").put("description", "A long story that starts slowly. ".repeat(12)).put("runtime", "132 min")
            .put("rating", "8.1").put("genres", JSONArray(listOf("Drama", "Crime")))
            .put("cast", JSONArray(List(9) { "Actor Number${it + 1}" })).put("director", JSONArray(listOf("Dee Rector")))
            .put("writer", JSONArray(listOf("Wri Ter"))).put("awards", "Won 2 prizes").put("country", "France")
            .put("trailers", JSONArray(listOf("abcdefghijk"))),
    ) { model, activity ->
        model.openTitleDetail(MOVIE, "movie", "Rich Film")
        pump("the title") { model.titleDetailState.value.let { it.detail != null && it.similar.isNotEmpty() } }
        settle()
        assertTrue("a trailer that can play has an action", shown("Trailer"))
        shot(activity, "movie-rich")
        activity.press(KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_DOWN)
        shot(activity, "movie-rich-more")
        activity.press(KeyEvent.KEYCODE_DPAD_DOWN)
        for (fact in listOf("Wri Ter", "Won 2 prizes", "France")) assertTrue(fact, shown(fact, part = true))
        shot(activity, "movie-rich-credits")
    }

    @Test
    fun aShowMovesFromPlayToSeasonsToEpisodes() = withTv(
        title(SHOW, "Long Show", "series").put("description", "A family story.").put("status", "Ended").put("releaseInfo", "2011–2015")
            .put("rating", "8.4").put("genres", JSONArray(listOf("Drama")))
            .put(
                "episodes",
                JSONArray(
                    List(20) {
                        val season = it / 10 + 1
                        val number = it % 10 + 1
                        JSONObject().put("id", "imdb:$SHOW:s%02de%02d".format(season, number)).put("season", season).put("episode", number)
                            .put("title", "Part $season-$number").put("overview", "What part $number is about.")
                            .put("released", "2011-08-%02dT07:00:00.000Z".format(number)).put("rating", "7.7")
                    },
                ),
            ),
    ) { model, activity ->
        model.openTitleDetail(SHOW, "series", "Long Show")
        pump("the title") { model.titleDetailState.value.detail != null }
        settle()
        assertTrue("the focus starts on Play: ${focused()}", "Play S1 E1" in focused())
        assertTrue("7.7 / 10 is the episode's", shown("7.7 / 10", part = true))
        shot(activity, "show")
        activity.press(KeyEvent.KEYCODE_DPAD_DOWN)
        assertTrue("then the seasons: ${focused()}", "Season 1" in focused())
        activity.press(KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_RIGHT)
        assertTrue("then the episodes: ${focused()}", "Part 1-2" in focused())
        shot(activity, "show-episode")
        activity.press(KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_RIGHT)
        assertTrue("season 2: ${focused()}", "Season 2" in focused())
        assertTrue(shown("Part 2-1", part = true))
        assertFalse(shown("Part 1-1", part = true))
        shot(activity, "show-season-2")
    }
}
