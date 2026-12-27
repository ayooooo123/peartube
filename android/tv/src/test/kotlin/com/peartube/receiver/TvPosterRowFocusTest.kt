package com.peartube.receiver

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.os.Looper
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.Entry
import com.peartube.app.ExternalImageCache
import com.peartube.app.LibraryCatalog
import com.peartube.app.Settings
import com.peartube.app.WatchProgress
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import kotlin.concurrent.thread
import kotlin.math.abs

/** Answers like the engine's art routes: 16:9 art, or a 2:3 poster for a path with "poster" or a title without wide art. */
private class ArtServer : AutoCloseable {
    private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val url = "http://127.0.0.1:${socket.localPort}"

    init {
        thread(isDaemon = true) {
            while (!socket.isClosed) {
                val client = runCatching { socket.accept() }.getOrNull() ?: break
                runCatching {
                    client.use {
                        val path = it.getInputStream().bufferedReader().readLine().orEmpty().split(' ').getOrElse(1) { "" }
                        val png = picture(path)
                        it.getOutputStream().apply {
                            write("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: ${png.size}\r\nConnection: close\r\n\r\n".toByteArray())
                            write(png)
                            flush()
                        }
                    }
                }
            }
        }
    }

    private fun picture(path: String): ByteArray {
        val poster = "poster" in path || NO_WIDE_ART in path
        val image = if (poster) Bitmap.createBitmap(200, 300, Bitmap.Config.ARGB_8888) else Bitmap.createBitmap(640, 360, Bitmap.Config.ARGB_8888)
        val hue = abs(path.substringAfterLast('/').hashCode() * 37 % 360).toFloat()
        val paint = Paint().apply {
            shader = LinearGradient(
                0f, 0f, image.width.toFloat(), image.height.toFloat(),
                android.graphics.Color.HSVToColor(floatArrayOf(hue, 0.55f, 0.85f)),
                android.graphics.Color.HSVToColor(floatArrayOf((hue + 50f) % 360f, 0.7f, 0.25f)),
                Shader.TileMode.CLAMP,
            )
        }
        Canvas(image).drawPaint(paint)
        return ByteArrayOutputStream().also { image.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
    }

    override fun close() = socket.close()

    companion object {
        const val NO_WIDE_ART = "tt9990000"
    }
}

/** Shows a screen with a D-pad, and moves its focus. */
@OptIn(ExperimentalTestApi::class, ExperimentalComposeUiApi::class)
abstract class TvPosterScreenTest(private val rule: ComposeTestRule) {
    private lateinit var controller: ActivityController<ComponentActivity>
    protected lateinit var artUrl: String
    private val art = ArtServer()

    @Before
    fun start() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        artUrl = art.url
        // The app picks the address of each picture. The public art host is answered here, not on the internet.
        ExternalImageCache.connectionFactoryForTesting = { address ->
            val url = if (ExternalImageCache.isLoopbackUrl(address)) URL(address) else URL(art.url + URL(address).path)
            url.openConnection() as HttpURLConnection
        }
        controller = Robolectric.buildActivity(ComponentActivity::class.java)
    }

    @After
    fun stop() {
        ExternalImageCache.connectionFactoryForTesting = null
        controller.pause().stop().destroy()
        art.close()
    }

    protected fun show(content: @androidx.compose.runtime.Composable () -> Unit) {
        controller.setup().windowFocusChanged(true).get().setContent(content = content)
        rule.waitForIdle()
    }

    protected fun press(key: Key) {
        rule.onNode(isFocused()).performKeyInput { pressKey(key) }
        rule.waitForIdle()
    }

    private fun pump() {
        shadowOf(Looper.getMainLooper()).idle()
        // The screens place the focus after a short delay, which runs on Compose's clock and not on the looper's.
        rule.mainClock.advanceTimeBy(50)
        rule.waitForIdle()
    }

    protected fun pumpUntil(what: String, done: () -> Boolean) {
        repeat(600) {
            pump()
            if (done()) return
            Thread.sleep(10)
        }
        val focused = runCatching { focusedText() }.getOrElse { "nothing" }
        throw AssertionError("never happened: $what. The focus is on: $focused")
    }

    /** Gives the pictures time to arrive and every motion time to end. */
    protected fun settle() = repeat(100) {
        pump()
        Thread.sleep(10)
    }

    /** What the focused control says: its text and its description. */
    protected fun focusedText(): String {
        val said = rule.onNode(isFocused()).fetchSemanticsNode().config
        val text = said.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }
        return (text + said.getOrNull(SemanticsProperties.ContentDescription).orEmpty()).joinToString(" ")
    }

    /** Writes the screen to the folder that the other TV render tests use, when it is set. */
    protected fun capture(name: String) {
        val directory = File(System.getenv("PEARTUBE_TV_SCREENSHOT_DIR")?.takeIf { it.isNotBlank() } ?: return)
        directory.mkdirs()
        val content = controller.get().findViewById<View>(android.R.id.content)
        val image = Bitmap.createBitmap(content.width, content.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { content.draw(Canvas(image)) }
        directory.resolve("$name.png").outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    // One dp is two px on this screen.
    protected fun widthOf(tag: String): Int = rule.onNodeWithTag(tag).fetchSemanticsNode().size.width / 2
    protected fun leftOf(tag: String): Int = (rule.onNodeWithTag(tag).fetchSemanticsNode().positionInWindow.x / 2).toInt()
    protected fun topOf(tag: String): Int = (rule.onNodeWithTag(tag).fetchSemanticsNode().positionInWindow.y / 2).toInt()

    protected val composed = HashMap<String, Int>()
    protected var titles by mutableStateOf(List(12) { "c$it" })

    /** One row, with a line of controls above and another row below. Card c3 has no wide art. */
    protected fun showRow(progress: Float? = null, pill: String = "") = show {
        Column(Modifier.fillMaxSize().background(TvBg)) {
            TvFocusButton("Above", onClick = {}, modifier = Modifier.testTag("above"))
            TvPosterRow(keys = titles) { index, slot ->
                val name = titles[index]
                SideEffect { composed.merge(name, 1, Int::plus) }
                TvPosterCard(
                    slot = slot,
                    title = "Title $name",
                    subtitle = "2024",
                    posterUrl = "$artUrl/v1/poster/$name",
                    wideUrl = "$artUrl/v1/backdrop/" + if (name == "c3") ArtServer.NO_WIDE_ART else name,
                    monogram = "T",
                    seed = index.toLong(),
                    thumbLookupKey = "",
                    modifier = Modifier.testTag(name),
                    pill = pill,
                    progress = progress,
                    onClick = {},
                )
            }
            Box(Modifier.testTag("below").fillMaxWidth().height(20.dp))
        }
    }

    protected fun focusOpen(name: String) {
        rule.onNodeWithTag(name).requestFocus()
        rule.waitForIdle()
        // A focus from outside the row goes to the card the row remembers. From there it can move to this one.
        rule.onNodeWithTag(name).requestFocus()
        rule.onNodeWithTag(name).assertIsFocused()
        pumpUntil("$name opens") { widthOf(name) == OPEN }
    }

    protected companion object {
        const val FOLDED = 120
        const val OPEN = 320
        const val FRAME_MS = 16L
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w960dp-h540dp-land-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TvPosterRowFocusTest private constructor(private val compose: ComposeTestRule) : TvPosterScreenTest(compose) {
    constructor() : this(createEmptyComposeRule())

    @get:Rule val rule = compose

    @Test
    fun theFocusedCardOpensAndNothingBelowMoves() {
        showRow(progress = 0.4f, pill = "S4 E3")
        val below = topOf("below")
        for (name in listOf("c0", "c1", "c2")) assertEquals(FOLDED, widthOf(name))
        capture("tv-poster-row-rest")

        // Only the remote moves the focus from here on.
        rule.onNodeWithTag("above").requestFocus()
        press(Key.DirectionDown)
        rule.onNodeWithTag("c0").assertIsFocused()
        press(Key.DirectionRight)
        rule.onNodeWithTag("c1").assertIsFocused()
        settle()
        assertEquals("the focused card opens", OPEN, widthOf("c1"))
        assertEquals(FOLDED, widthOf("c0"))
        assertEquals(FOLDED, widthOf("c2"))
        assertEquals("the next card makes room", leftOf("c1") + OPEN + TvPosterGap.value.toInt(), leftOf("c2"))
        assertEquals(below, topOf("below"))
        capture("tv-poster-row-focused")

        press(Key.DirectionUp)
        rule.onNodeWithTag("above").assertIsFocused()
        settle()
        for (name in listOf("c0", "c1", "c2")) assertEquals("$name folds", FOLDED, widthOf(name))
        assertEquals(below, topOf("below"))
    }

    @Test
    fun oneCardFoldsWhileTheNextOpens() {
        showRow()
        focusOpen("c1")
        focusOpen("c0")
        val below = topOf("below")
        rule.mainClock.autoAdvance = false
        rule.onNodeWithTag("c1").requestFocus()
        rule.mainClock.advanceTimeBy(FRAME_MS * 7)
        capture("tv-poster-row-moving")
        assertTrue("c1 is ${widthOf("c1")} wide", widthOf("c1") in FOLDED + 20..OPEN - 20)
        assertEquals("the row keeps its length", (FOLDED + OPEN).toFloat(), (widthOf("c0") + widthOf("c1")).toFloat(), 1f)
        assertEquals(below, topOf("below"))
        rule.mainClock.autoAdvance = true
        rule.waitForIdle()
        assertEquals(FOLDED, widthOf("c0"))
        assertEquals(OPEN, widthOf("c1"))
    }

    @Test
    fun leavingTheRowFoldsTheCardAndComingBackLandsOnIt() {
        showRow()
        focusOpen("c2")
        press(Key.DirectionUp)
        rule.onNodeWithTag("above").assertIsFocused()
        assertEquals(FOLDED, widthOf("c2"))
        press(Key.DirectionDown)
        rule.onNodeWithTag("c2").assertIsFocused()
        assertEquals(OPEN, widthOf("c2"))
    }

    @Test
    fun aCardWithoutWideArtStaysAPoster() {
        showRow()
        focusOpen("c2")
        rule.onNodeWithTag("c3").requestFocus()
        pumpUntil("c2 folds") { widthOf("c2") == FOLDED }
        // The answer, a poster, has time to arrive.
        repeat(40) {
            Thread.sleep(10)
            shadowOf(Looper.getMainLooper()).idle()
            rule.waitForIdle()
            assertEquals(FOLDED, widthOf("c3"))
        }
        rule.onNodeWithTag("c3").assertIsFocused()
        capture("tv-poster-row-no-wide-art")
    }

    @Test
    fun theRowScrollsToItsEndsAndNoFurther() {
        showRow()
        focusOpen("c0")
        val start = leftOf("c0")
        assertEquals(TvPageInset.value.toInt(), start)
        repeat(titles.lastIndex) { press(Key.DirectionRight) }
        rule.onNodeWithTag("c11").assertIsFocused()
        pumpUntil("c11 opens") { widthOf("c11") == OPEN }
        assertEquals(960f - TvPageInset.value, (leftOf("c11") + OPEN).toFloat(), 1f)
        press(Key.DirectionRight)
        rule.onNodeWithTag("c11").assertIsFocused()
        repeat(titles.lastIndex) { press(Key.DirectionLeft) }
        rule.onNodeWithTag("c0").assertIsFocused()
        assertEquals(start, leftOf("c0"))
    }

    @Test
    fun aRemovedFocusedCardGivesTheFocusToTheOneInItsPlace() {
        showRow()
        focusOpen("c2")
        rule.runOnIdle { titles = titles - "c2" }
        pumpUntil("c3 takes the focus") {
            runCatching { rule.onNodeWithTag("c3").assertIsFocused() }.isSuccess
        }
        rule.runOnIdle { titles = titles - "c3" }
        pumpUntil("c4 takes the focus and opens") {
            runCatching { rule.onNodeWithTag("c4").assertIsFocused() }.isSuccess && widthOf("c4") == OPEN
        }
    }

    @Test
    fun aFocusMoveDoesNotComposeTheRowAgain() {
        showRow()
        focusOpen("c1")
        focusOpen("c0")
        rule.runOnIdle { composed.clear() }
        focusOpen("c1")
        assertEquals("rows of cards composed for one focus move", emptyMap<String, Int>(), composed.toMap())
    }
}

private object NoMotion : MotionDurationScale {
    override val scaleFactor = 0f
}

/** With the system's animations off. */
@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w960dp-h540dp-land-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TvPosterRowNoMotionTest private constructor(private val compose: ComposeTestRule) : TvPosterScreenTest(compose) {
    constructor() : this(createEmptyComposeRule(NoMotion))

    @get:Rule val rule = compose

    @Test
    fun theCardSnapsOpen() {
        showRow()
        focusOpen("c1")
        focusOpen("c0")
        rule.mainClock.autoAdvance = false
        rule.onNodeWithTag("c1").requestFocus()
        rule.mainClock.advanceTimeBy(FRAME_MS * 3)
        assertEquals(OPEN, widthOf("c1"))
        assertEquals(FOLDED, widthOf("c0"))
    }
}

/** The browse screens in the app's root, with a library, a watch history and catalogue shelves. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w960dp-h540dp-land-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TvBrowseScreensTest private constructor(private val compose: ComposeTestRule) : TvPosterScreenTest(compose) {
    constructor() : this(createEmptyComposeRule())

    @get:Rule val rule = compose

    private val names = listOf(
        "Harbour Light", "The Long Coast", "Night Ferry", "Paper Birds", "Winter Orchard", "Glass Mountain",
        "Signal Hill", "The Quiet Room", "Copper Sky", "Low Tide", "Marble Road", "North Window",
    )

    private fun imdb(index: Int) = "tt99900${10 + index}"

    @Suppress("UNCHECKED_CAST")
    private fun <T> TvModel.put(field: String, value: T) {
        val state = TvModel::class.java.getDeclaredField(field).apply { isAccessible = true }.get(this)
        (state as MutableStateFlow<T>).value = value
    }

    private fun model(): TvModel {
        val context = ApplicationProvider.getApplicationContext<Application>()
        Settings(tracker = "a".repeat(64)).save(File(context.noBackupFilesDir, "cast"))
        val model = TvModel(context, ReceiverWorker(context))
        val entries = names.mapIndexed { index, name ->
            Entry.from(
                JSONObject().put("key", "k$index").put("id", "imdb:${imdb(index)}").put("title", name)
                    .put("size", 100).put("streamUrl", "").put("sourceKind", "channel"),
            )
        }
        model.put("_catalog", LibraryCatalog.build(entries))
        model.put(
            "_watchHistory",
            entries.take(5).mapIndexed { index, entry ->
                entry.key to WatchProgress(entry.key, entry.id, (index + 1) * 900_000L, 6_000_000L, 1_000L - index)
            }.toMap(),
        )
        model.put(
            "_homeShelves",
            listOf("Trending Movies" to 0, "New this week" to 3).map { (title, from) ->
                TvCatalogShelf(
                    id = title, title = title, type = "movie",
                    items = names.indices.map {
                        val at = (it + from) % names.size
                        CatalogBrowseItem(
                            imdbId = imdb(at), id = "imdb:${imdb(at)}", title = names[at], year = 2010 + at,
                            rating = "7.${at % 10}", runtime = "${90 + at} min", genres = listOf("Drama", "Mystery"),
                            description = "A lighthouse keeper finds a boat with no crew, and a radio that still answers.",
                        )
                    },
                    hasMore = false,
                )
            },
        )
        model.put("_apiUrl", artUrl)
        return model
    }

    /** The film on the focused card. The card says more once its wide art is there, so its whole text can change in place. */
    private fun focusedFilm(): String {
        val said = focusedText()
        return names.singleOrNull { it in said } ?: throw AssertionError("no film has the focus: $said")
    }

    @Test
    fun aTabChosenFromAPhoneTakesTheFocusFromTheOldPage() {
        val model = model()
        show { TvRootScreen(model = model) }
        pumpUntil("the first card has the focus") { runCatching { "Harbour Light" in focusedText() }.getOrDefault(false) }
        press(Key.DirectionRight)
        rule.runOnIdle { model.selectTab(TvTab.Library) }
        pumpUntil("a filter has the focus") { runCatching { "Movies (12)" in focusedText() }.getOrDefault(false) }
        rule.runOnIdle { model.selectTab(TvTab.Home) }
        pumpUntil("the card it was left on has the focus") { runCatching { "The Long Coast" in focusedText() }.getOrDefault(false) }
    }

    @Test
    fun homeKeepsEachRowsPlaceAndUpLeadsToTheTopBar() {
        val model = model()
        show { TvRootScreen(model = model) }
        pumpUntil("the first card has the focus") { runCatching { "Harbour Light" in focusedText() }.getOrDefault(false) }
        capture("tv-home")
        press(Key.DirectionRight)
        press(Key.DirectionRight)
        assertTrue(focusedText(), "Night Ferry" in focusedText())
        val open = tvWideWidth(TvHomePosterWidth).value.toInt()
        pumpUntil("the third card opens") { rule.onNode(isFocused()).fetchSemanticsNode().size.width / 2 == open }
        capture("tv-home-right")

        press(Key.DirectionDown)
        val below = focusedText()
        press(Key.DirectionUp)
        assertTrue("back on the card it was left on: ${focusedText()}", "Night Ferry" in focusedText())
        assertTrue("Down left the row: $below", "Night Ferry" !in below)

        press(Key.DirectionUp)
        assertTrue("the top bar: ${focusedText()}", TvTab.Home.label in focusedText())
        press(Key.DirectionDown)
        assertTrue("the same card again: ${focusedText()}", "Night Ferry" in focusedText())
    }

    @Test
    fun theLibraryGridKeepsTheColumnAndTheFilters() {
        val model = model()
        model.selectTab(TvTab.Library)
        show { TvRootScreen(model = model) }
        pumpUntil("a filter has the focus") { runCatching { "Movies (12)" in focusedText() }.getOrDefault(false) }
        press(Key.DirectionDown)
        val first = focusedFilm()
        press(Key.DirectionRight)
        Thread.sleep(300)
        rule.waitForIdle()
        capture("tv-library")
        val second = focusedFilm()
        assertTrue("Right moves on from $first", second != first)
        press(Key.DirectionDown)
        assertTrue("Down moves on from $second", focusedFilm() != second)
        press(Key.DirectionUp)
        assertEquals(second, focusedFilm())
    }

    @Test
    fun aTitlePageGoesBackToItsCard() {
        val model = model()
        show { TvRootScreen(model = model) }
        pumpUntil("the first card has the focus") { runCatching { "Harbour Light" in focusedText() }.getOrDefault(false) }
        press(Key.DirectionDown)
        press(Key.DirectionRight)
        press(Key.DirectionRight)
        val before = focusedFilm()
        press(Key.DirectionRight)
        val left = focusedFilm()
        rule.runOnIdle { model.openTitleDetail(imdbId = imdb(3), type = "movie", fallbackTitle = names[3]) }
        rule.waitForIdle()
        rule.runOnIdle { model.navigateBack() }
        pumpUntil("the focus is back on $left") { runCatching { focusedFilm() == left }.getOrDefault(false) }
        // The shelves below have this film too, but after another one.
        press(Key.DirectionLeft)
        assertEquals("the same row", before, focusedFilm())
    }

    // The account page reads the receiver setting from the app.
    @Test
    @Config(application = ReceiverApp::class)
    fun everyTopTabOpensItsScreen() {
        // The app would start the engine and its ports when the activity starts.
        val availability = ReflectionHelpers.getField<ReceiverAvailability>(ApplicationProvider.getApplicationContext<ReceiverApp>(), "availability")
        val ignore: (Boolean) -> Unit = {}
        ReflectionHelpers.setField(availability, "onActiveChanged", ignore)
        val model = model()
        show { TvRootScreen(model = model) }
        // Each text is on that tab's screen only. Home is last: it is open at the start.
        val screens = listOf(
            TvTab.Library to "Movies (12)",
            TvTab.Listen to "Albums (0)",
            TvTab.Discover to "Popular Grid",
            TvTab.Search to "Search All",
            TvTab.Account to "Account & TV Settings",
            TvTab.Home to "Continue watching",
        )
        for ((tab, text) in screens) {
            rule.runOnIdle { model.selectTab(tab) }
            rule.waitForIdle()
            capture("tv-${tab.name.lowercase()}")
            assertEquals(tab, model.navState.value.activeTab)
            rule.onNodeWithText(text).assertIsDisplayed()
        }
    }
}
