package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.Screen
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.WatchFilter
import com.peartube.app.WatchProgress
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File

/**
 * The Watch room (design frames 5–8): Home's one filter over every section, See all and its orders, My list's
 * chips, and the title page's controls. Each case starts the full app and taps through it. Titles are neutral
 * test input.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class WatchRoomTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val models = mutableListOf<AppModel>()

    @Before fun noNetwork() {
        // Refused as a cancellation, so a composable that asks for cover art stops quietly instead of crashing.
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
    }

    @After fun dispose() {
        models.forEach(::release)
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    @Test fun seeAllOpensTheKindItWasTappedFrom() {
        start()
        open(SEE_ALL_SERIES, "TV shows")
        assertTrue("See all for TV shows is not titled TV shows", exists(hasText("TV shows") and isHeading()))
        assertEquals("See all for TV shows lists", listOf("Show 1", "Show 2"), gridTitles())
        back()
        open(SEE_ALL_MOVIES, "Movies")
        assertTrue("See all for Movies is not titled Movies", exists(hasText("Movies") and isHeading()))
        assertEquals("See all for Movies lists", listOf("Movie A", "Movie B", "Movie C"), gridTitles())
    }

    @Test fun eachSeeAllOrderSortsAsItsChipSays() {
        start()
        open(SEE_ALL_MOVIES, "Movies")
        // Added (catalog order) B, C, A; years B 1999, A 1985, C none; only B has been watched.
        val expected = linkedMapOf(
            "Recently added" to listOf("Movie A", "Movie C", "Movie B"),
            "A to Z" to listOf("Movie A", "Movie B", "Movie C"),
            "Year" to listOf("Movie B", "Movie A", "Movie C"),
            "Not watched" to listOf("Movie A", "Movie C"),
        )
        val wrong = expected.mapNotNull { (chip, order) ->
            if (!exists(hasText(chip))) return@mapNotNull "no $chip chip"
            rule.onAllNodes(hasText(chip)).onFirst().performClick()
            rule.waitForIdle()
            gridTitles().takeIf { it != order }?.let { "$chip shows $it, not $order" }
        }
        assertTrue("See all's orders are wrong:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    @Test fun backFromSeeAllKeepsHomesFilterAndScroll() {
        val model = start()
        tapControl("Movies")
        assertTrue("the Movies filter did not apply", model.watchFilter.value == WatchFilter.Movies)
        val home = rule.onAllNodes(hasScrollAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
        home.onFirst().performTouchInput { swipeUp() }
        rule.waitForIdle()
        val before = homeScroll()
        assertTrue("Watch › Home has no See all for Movies", reveal(hasTestTag(SEE_ALL_MOVIES)))
        assertTrue("Watch › Home did not scroll", before > 0f)
        val scrolled = homeScroll()
        open(SEE_ALL_MOVIES, "Movies")
        back()
        assertTrue("Back from See all lost the Movies filter", exists(hasText("Movies") and isSelected()))
        assertTrue("Back from See all lost the Movies filter in the model", model.watchFilter.value == WatchFilter.Movies)
        assertEquals("Back from See all lost Home's scroll", scrolled, homeScroll(), 0.5f)
    }

    @Test fun myListChipsFilterTheRowsAndTheEmptyStateFollows() {
        start()
        tapBar("Watch")
        val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("My list")
        rule.onAllNodes(tab).onFirst().performClick()
        rule.waitForIdle()
        val all = listOf("Movie A", "Movie B", "Movie C", "Show 1", "Show 2", "Clip 1")
        val cases = linkedMapOf(
            "On this phone" to listOf("Movie B"),
            "Watched" to listOf("Movie B"),
            "Saved" to listOf("Movie B", "Show 2"),
            "All" to all,
        )
        val wrong = mutableListOf<String>()
        for ((chip, shown) in cases) {
            if (!exists(hasText(chip))) { wrong += "no $chip chip"; continue }
            rule.onAllNodes(hasText(chip)).onFirst().performClick()
            rule.waitForIdle()
            val seen = all.filter { reveal(hasText(it)) }
            if (seen != shown) wrong += "$chip shows $seen, not $shown"
        }
        // TV Shows with Watched leaves nothing, and the empty state says why.
        if (exists(hasText("Watched"))) {
            rule.onAllNodes(hasText("Watched")).onFirst().performClick()
            tapControl("TV Shows")
            if (all.any { exists(hasText(it)) }) wrong += "TV Shows + Watched still shows a title"
            if (!exists(hasText("Nothing watched yet."))) wrong += "TV Shows + Watched does not say \"Nothing watched yet.\""
        }
        assertTrue("My list's chips are wrong:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    @Test fun watchHomesFilterAppliesToEverySection() {
        val model = start()
        tapBar("Watch")
        val wrong = mutableListOf<String>()
        // Saved: only Movie B and Show 2 are on this device, so no section (hero, Keep watching, shelves) shows another.
        model.watchSavedOnly.value = true
        rule.waitForIdle()
        for (title in listOf("Movie A", "Movie C", "Show 1", "Clip 1")) if (reveal(hasText(title))) wrong += "Saved shows $title"
        for (title in listOf("Movie B", "Show 2")) if (!reveal(hasText(title))) wrong += "Saved hides $title"
        model.watchSavedOnly.value = false
        // Movies: the started Movie B still heads Home, in the hero and in Keep watching (design at-5).
        model.watchFilter.value = WatchFilter.Movies
        rule.waitForIdle()
        if (!reveal(hasText("Continue"))) wrong += "Movies hides the Continue hero for the started Movie B"
        if (!reveal(hasText("Keep watching"))) wrong += "Movies hides Keep watching, which holds the started Movie B"
        // TV Shows: the started Movie B is a film, so neither the hero nor Keep watching shows it.
        model.watchFilter.value = WatchFilter.Series
        rule.waitForIdle()
        for (title in listOf("Movie A", "Movie B", "Movie C", "Clip 1")) if (reveal(hasText(title))) wrong += "TV Shows shows $title"
        assertTrue("Watch › Home's filter misses a section:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    @Test fun theTitlePageShowsItsKindAndKeepsEveryAction() {
        val model = start()
        // Opened by its route, so the page itself is what is checked, not how Home reaches it.
        model.pushScreen(Screen.TitleDetail("movie:tt0000101"))
        rule.waitForIdle()
        assertTrue("Movie A's page did not open", exists(hasText("Movie A")))
        val wrong = mutableListOf<String>()
        if (!exists(hasText("FILM"))) wrong += "no FILM tag over the title"
        if (!exists(hasContentDescription("Download"))) wrong += "no Download button beside Play"
        if (!exists(hasContentDescription("Cast to TV"))) wrong += "no Cast button"
        // The menu itself is unchanged; Robolectric here has no resources to open a Material menu.
        if (!exists(hasContentDescription("More options"))) wrong += "no More options"
        assertTrue("The title page is missing controls:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    // ---- Helpers ----

    private fun start(): AppModel {
        val app = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val activity = app.get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        model.settings.value = model.settings.value.copy(sources = listOf(SourceSpec(CHANNEL, alias = "Video channel A")))
        model.entries.value = ENTRIES
        model.watchHistory.value = mapOf(
            "movie-b" to WatchProgress("movie-b", "imdb:tt0000102", positionMs = 600_000L, durationMs = 6_000_000L, updatedAt = 2L),
        )
        activity.setContent { App(model, PlayerHost(activity)) }
        rule.waitForIdle()
        tapBar("Watch")
        return model
    }

    private fun tapBar(label: String) {
        val bar = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasContentDescription(label)
        assertTrue("the bar has no $label", exists(bar))
        rule.onAllNodes(bar).onFirst().performClick()
        rule.waitForIdle()
    }

    private fun tapControl(label: String) {
        val control = hasText(label) and !isHeading()
        assertTrue("no $label on screen", reveal(control))
        rule.onAllNodes(control).onFirst().performClick()
        rule.waitForIdle()
    }

    /**
     * Taps Watch › Home's See all for one shelf, as TalkBack does: a scroll can leave the link under the room's
     * header, where a touch would land on the header.
     */
    private fun open(tag: String, shelf: String) {
        assertTrue("Watch › Home has no See all for $shelf", reveal(hasTestTag(tag)))
        rule.onNode(hasTestTag(tag)).performSemanticsAction(SemanticsActions.OnClick)
        rule.waitForIdle()
    }

    private fun back() {
        assertTrue("no Back", exists(hasContentDescription("Back")))
        rule.onAllNodes(hasContentDescription("Back")).onFirst().performClick()
        rule.waitForIdle()
    }

    /** See all's titles in reading order: by row, then left to right. */
    private fun gridTitles(): List<String> {
        val texts = rule.onAllNodes(hasAnyAncestor(hasTestTag(SEE_ALL_GRID)) and SemanticsMatcher.keyIsDefined(SemanticsProperties.Text))
            .fetchSemanticsNodes()
        return texts
            .sortedWith(compareBy({ it.boundsInRoot.top.toInt() / 40 }, { it.boundsInRoot.left }))
            .mapNotNull { node -> node.config.getOrNull(SemanticsProperties.Text)?.joinToString("")?.takeIf { it.startsWith("Movie ") || it.startsWith("Show ") } }
            .distinct()
    }

    private fun homeScroll(): Float = rule.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
        .fetchSemanticsNodes().maxOf { it.config[SemanticsProperties.VerticalScrollAxisRange].value() }

    private fun reveal(target: SemanticsMatcher): Boolean {
        if (exists(target)) return true
        val containers = rule.onAllNodes(hasScrollAction())
        for (i in containers.fetchSemanticsNodes().indices) {
            if (exists(target)) break
            runCatching { containers[i].performScrollToNode(target) }
        }
        rule.waitForIdle()
        return exists(target)
    }

    private fun exists(matcher: SemanticsMatcher) = rule.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()

    // AppModel.onCleared only unregisters the receiver; release the worker as in LanTvDiscoveryModelTest.
    private fun release(model: AppModel) {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
    }

    private companion object {
        // By value, so this test compiles where the tags are missing and fails there by assertion.
        const val SEE_ALL_MOVIES = "watch-see-all-movies"
        const val SEE_ALL_SERIES = "watch-see-all-series"
        const val SEE_ALL_GRID = "watch-see-all-grid"
        const val CHANNEL = "video-channel-a"

        fun entry(key: String, id: String, title: String, local: Boolean, pinned: Boolean = false, year: String? = null, source: String = "") =
            Entry(
                key = key, id = id, title = title, size = 1_000_000L, sha256 = "sha-$key", local = local, pinned = pinned,
                streamUrl = "", sourceKind = "channel", source = source, year = year,
            )

        /** Catalog order: Movie B, Movie C, Movie A. Movie B is kept on this phone; Show 2 is saved, not kept. */
        val ENTRIES = listOf(
            entry("movie-b", "imdb:tt0000102", "Movie B", local = true, pinned = true, year = "1999"),
            entry("show-1", "imdb:tt0000201:s01e01", "Show 1", local = false),
            entry("movie-c", "imdb:tt0000103", "Movie C", local = false),
            entry("show-2", "imdb:tt0000202:s01e01", "Show 2", local = true),
            entry("clip-1", "clip-1", "Clip 1", local = false, source = CHANNEL),
            entry("movie-a", "imdb:tt0000101", "Movie A", local = false, year = "1985"),
        )
    }
}
