package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.Screen
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File

/**
 * The Watch room as design frames 5–8 draw it: Home, My list, a film's page, a show's page and See all. Every title
 * comes from [FIXTURE], measured on the relay catalog; nothing else is filled in, so the catalog's gaps (no years,
 * no genres, no watch history) show as they are. Each capture is saved as a PNG under build/watch/ (390 x 844 dp
 * at 2x, the frames' size).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class WatchCaptureTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity
    private val models = mutableListOf<AppModel>()

    @After fun dispose() {
        models.forEach(::release)
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    @Test fun theWatchRoomMatchesFramesFiveToEight() {
        // Refused as a cancellation, so a composable that asks for cover art stops quietly instead of crashing.
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val entries = fixtureEntries()
        val model = show(entries)

        tapBar("Watch")
        capture("5-watch-home")
        assertTrue("Watch › Home shows no measured film", reveal(hasText(FILM)))

        rule.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("My list")).onFirst().performClick()
        capture("6-my-list")
        assertTrue("My list shows no measured show", reveal(hasText(SHOW)))

        model.pushScreen(Screen.TitleDetail(FILM_KEY))
        capture("7-film-page")
        assertTrue("the film's page shows no title", reveal(hasText(FILM)))
        model.popScreen()

        model.pushScreen(Screen.TitleDetail(SHOW_KEY))
        capture("7b-show-page")
        assertTrue("the show's page shows no title", reveal(hasText(SHOW)))
        model.popScreen()

        rule.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("Home")).onFirst().performClick()
        rule.waitForIdle()
        assertTrue("Watch › Home has no See all for Movies", reveal(hasTestTag(SEE_ALL_MOVIES)))
        rule.onNode(hasTestTag(SEE_ALL_MOVIES)).performSemanticsAction(SemanticsActions.OnClick)
        capture("8-see-all-movies")
        assertTrue("See all shows no measured film", reveal(hasText(FILM)))
    }

    // Neutral titles, no measurements: none of these surfaces can claim a copy.
    @Test
    @Config(qualifiers = "w320dp-h800dp-xhdpi")
    fun narrowWatchKeepsThePearOnHomeMyListAndTitlePages() {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val film = Entry(
            key = "film", id = "imdb:tt0103064", title = "Film A", size = 100, sha256 = "a",
            local = false, streamUrl = "", sourceKind = "channel", swarmState = "discovering", healthOpen = true,
        )
        val show = film.copy(key = "show", id = "imdb:tt0417299:s01e01", title = "Show B", season = 1, episode = 1)
        val model = show(listOf(film, show))
        val checking = hasContentDescription("Still checking who has a copy.")
        tapBar("Watch")
        capture("narrow-home")
        val home = exists(checking)
        rule.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("My list")).onFirst().performClick()
        capture("narrow-list")
        val rows = rule.onAllNodes(checking).fetchSemanticsNodes().size
        model.pushScreen(Screen.TitleDetail(FILM_KEY))
        capture("narrow-film")
        val filmPage = reveal(checking)
        model.popScreen()
        model.pushScreen(Screen.TitleDetail(SHOW_KEY))
        capture("narrow-show")
        assertTrue("Home hero should report checking", home)
        assertEquals("My list should report checking on both rows", 2, rows)
        assertTrue("Film page should report checking", filmPage)
        assertTrue("Show page should report checking", reveal(checking))
    }

    @Test
    fun aSavedFilmReadsHereAndARestingShowMakesNoClaim() {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        // What an engine reports for a closed file: 'discovering', though no lookup runs.
        val film = Entry(
            key = "film", id = "imdb:tt0103064", title = "Film A", size = 100, sha256 = "a",
            local = true, streamUrl = "", sourceKind = "channel", swarmState = "discovering",
        )
        val show = film.copy(key = "show", id = "imdb:tt0417299:s01e01", title = "Show B", season = 1, episode = 1, local = false)
        val model = show(listOf(film, show))
        val checking = hasContentDescription("checking", substring = true, ignoreCase = true)
        val here = hasContentDescription("On this phone.")
        tapBar("Watch")
        assertFalse("Home claims a running check", reveal(checking))
        rule.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("My list")).onFirst().performClick()
        capture("resting-list")
        assertFalse("My list claims a running check", exists(checking))
        assertEquals("only the saved film is here", 1, rule.onAllNodes(here).fetchSemanticsNodes().size)
        model.pushScreen(Screen.TitleDetail(FILM_KEY))
        rule.waitForIdle()
        assertTrue("the film's page says it is here", reveal(here))
        assertFalse("the film's page claims a running check", exists(checking))
        model.popScreen()
        model.pushScreen(Screen.TitleDetail(SHOW_KEY))
        rule.waitForIdle()
        assertFalse("the show's page claims a running check", reveal(checking))
    }

    private fun show(entries: List<Entry>): AppModel {
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        model.settings.value = model.settings.value.copy(sources = listOf(SourceSpec("relay-catalog", alias = "Relay catalog")))
        model.entries.value = entries
        activity.setContent { App(model, PlayerHost(activity)) }
        rule.waitForIdle()
        return model
    }

    private fun tapBar(label: String) {
        val bar = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasContentDescription(label)
        rule.onAllNodes(bar).onFirst().performClick()
        rule.waitForIdle()
    }

    private fun capture(name: String) {
        rule.waitForIdle()
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/watch").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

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

    /** The fixture's entries; every value must be settled, with its source and the time it was measured. */
    private fun fixtureEntries(): List<Entry> {
        val list = JSONObject(FIXTURE).getJSONArray("entries")
        return (0 until list.length()).map { i ->
            val item = list.getJSONObject(i)
            val values = item.keys().asSequence().associateWith { item.getJSONObject(it) }
            for ((name, value) in values) {
                assertTrue("entry $i $name has a source", value.optString("source").isNotBlank())
                assertTrue("entry $i $name has measuredAt", value.optString("measuredAt").isNotBlank())
                assertEquals("entry $i $name is settled", "settled", value.optString("state"))
            }
            fun v(name: String) = values.getValue(name).get("value")
            val id = v("id") as String
            Entry(
                key = id, id = id, title = v("title") as String, size = (v("size") as Number).toLong(), sha256 = "sha-$i",
                local = v("local") as Boolean, streamUrl = "", sourceKind = "channel", source = "relay-catalog",
                season = values["season"]?.getInt("value"), episode = values["episode"]?.getInt("value"),
            )
        }
    }

    private companion object {
        const val SEE_ALL_MOVIES = "watch-see-all-movies"
        const val FILM = "Terminator 2: Judgment Day"
        const val FILM_KEY = "movie:tt0103064"
        const val SHOW = "Avatar: The Last Airbender"
        const val SHOW_KEY = "show:tt0417299"

        private const val AT = "2026-12-19T05:20:19Z"
        private fun row(vararg fields: Pair<String, Any>): String = fields.joinToString(",\n", "    {\n", "\n    }") { (name, value) ->
            val shown = if (value is String) JSONObject.quote(value) else value.toString()
            val what = "GET /v1/entries: $name" + if (name == "local") " (a whole copy on the relay host)" else ""
            "      \"$name\": { \"value\": $shown, \"source\": \"$what\", \"measuredAt\": \"$AT\", \"state\": \"settled\" }"
        }

        /** Real catalog rows: GET http://<relay>/v1/entries, read once; no years, genres or history were measured. */
        val FIXTURE: String = listOf(
            row("id" to "imdb:tt0103064", "title" to FILM, "size" to 52909268332L, "local" to true),
            row("id" to "imdb:tt0105435", "title" to "Sneakers", "size" to 35165636023L, "local" to true),
            row("id" to "imdb:tt0108037", "title" to "The Sandlot", "size" to 21035352366L, "local" to true),
            row("id" to "imdb:tt0371746", "title" to "Iron Man", "size" to 56590514674L, "local" to true),
            row("id" to "imdb:tt0499549", "title" to "Avatar", "size" to 76580165502L, "local" to true),
            row("id" to "imdb:tt0417299:s01e01", "title" to SHOW, "size" to 1345417751L, "local" to true, "season" to 1, "episode" to 1),
            row("id" to "imdb:tt0417299:s02e08", "title" to SHOW, "size" to 1348352007L, "local" to true, "season" to 2, "episode" to 8),
            row("id" to "imdb:tt0417299:s03e02", "title" to SHOW, "size" to 1073504707L, "local" to true, "season" to 3, "episode" to 2),
            row("id" to "imdb:tt35854736:s01e01", "title" to "Avatar: Seven Havens", "size" to 382397047L, "local" to true, "season" to 1, "episode" to 1),
            row("id" to "clip:8ca867855cbd76bd", "title" to "Lying From You - Linkin Park (Meteora)", "size" to 4436906L, "local" to true),
            row("id" to "clip:b540e8baf91bc8d2", "title" to "Korn - Blind (Official HD Video)", "size" to 302137351L, "local" to true),
        ).joinToString(",\n", "{\n  \"entries\": [\n", "\n  ]\n}")
    }
}
