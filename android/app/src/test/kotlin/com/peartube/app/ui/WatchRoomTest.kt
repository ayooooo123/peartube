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
import androidx.compose.ui.test.hasClickAction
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
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.test.swipeUp
import com.peartube.app.AppModel
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CinemaDiscoverData
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.Screen
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.WatchFilter
import com.peartube.app.WatchProgress
import com.peartube.app.isSaved
import com.peartube.app.player.PlayerHost
import com.peartube.shared.CatalogShelf
import com.peartube.shared.RecentWatchEntry
import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import kotlin.math.abs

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
            "On this phone" to listOf("Movie B", "Show 2"),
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

    @Test fun everySavedMarkAgreesWithTheSavedFilter() {
        // Show 2 has two episodes and only the first is on this device: partly saved, so saved like Movie B.
        val model = start(ENTRIES + entry("show-2-e2", "imdb:tt0000202:s01e02", "Show 2", local = false))
        val saved = linkedMapOf("Movie B" to true, "Show 2" to true, "Movie A" to false)
        val wrong = mutableListOf<String>()
        fun say(where: String, title: String, marked: Boolean) =
            "$where: $title ${if (marked) "has a saved mark, but Saved leaves it out" else "has no saved mark, but Saved lists it"}"

        for ((title, isSaved) in saved) {
            val marked = reveal(hasText(title) and hasContentDescription(SAVED_MARK))
            if (marked != isSaved) wrong += say("Watch › Home poster", title, marked)
        }

        val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("My list")
        rule.onAllNodes(tab).onFirst().performClick()
        rule.waitForIdle()
        if (exists(hasText("Saved"))) {
            rule.onAllNodes(hasText("Saved")).onFirst().performClick()
            rule.waitForIdle()
            val listed = saved.keys.filter { reveal(hasText(it)) }
            if (listed != saved.filterValues { it }.keys.toList()) wrong += "My list › Saved lists $listed"
        } else {
            wrong += "My list has no Saved chip"
        }
        if (exists(hasText("All"))) {
            rule.onAllNodes(hasText("All")).onFirst().performClick()
            rule.waitForIdle()
            for ((title, isSaved) in saved) {
                val marked = reveal(hasText(title) and hasContentDescription(SAVED_MARK))
                if (marked != isSaved) wrong += say("My list row", title, marked)
            }
        } else {
            wrong += "My list has no All chip"
        }

        // The title page's own mark stands alone, beside the facts; marks inside poster cards carry a title.
        val pageMark = hasContentDescription(SAVED_MARK) and !SemanticsMatcher.keyIsDefined(SemanticsProperties.Text)
        for ((title, key) in listOf("Movie B" to "movie:tt0000102", "Show 2" to "show:tt0000202", "Movie A" to "movie:tt0000101")) {
            model.pushScreen(Screen.TitleDetail(key))
            rule.waitForIdle()
            val marked = exists(pageMark)
            if (marked != saved.getValue(title)) wrong += say("Title page", title, marked)
            model.popScreen()
            rule.waitForIdle()
        }

        // Recently Watched under Saved: a library watch, or a catalog watch recorded by IMDb id, stays exactly when
        // its title is saved. Each card's title differs from the shelves' so only the Recently Watched card can match.
        val recent = listOf("Show 2" to "show-2", "Movie A" to "movie-a").map { (title, key) ->
            RecentWatchEntry(
                id = key, kind = "library", title = "Last night: $title", entryKey = key,
                positionMs = 600_000L, durationMs = 1_000_000L, watchedAtMs = 1L,
            )
        } + listOf("Show 2" to "tt0000202", "Movie A" to "tt0000101").map { (title, imdb) ->
            RecentWatchEntry(
                id = "imdb:$imdb", kind = "catalog", title = "Streamed: $title", imdbId = imdb,
                positionMs = 600_000L, durationMs = 1_000_000L, watchedAtMs = 2L,
            )
        }
        @Suppress("UNCHECKED_CAST")
        (AppModel::class.java.getDeclaredField("_recentWatches").apply { isAccessible = true }.get(model) as MutableStateFlow<List<RecentWatchEntry>>)
            .value = recent
        tapBar("Watch")
        rule.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("Home")).onFirst().performClick()
        model.watchSavedOnly.value = true
        rule.waitForIdle()
        for (card in listOf("Last night", "Streamed")) {
            for ((title, isSaved) in listOf("Show 2" to true, "Movie A" to false)) {
                val kept = reveal(hasText("$card: $title"))
                if (kept != isSaved) {
                    wrong += "Recently Watched under Saved: \"$card: $title\" is ${if (kept) "kept, though Saved leaves it out" else "left out, though Saved lists it"}"
                }
            }
        }
        assertTrue("Watch's saved marks disagree with Saved:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    @Test fun aFilteredShelfAsksForMoreOnlyWhenScrolled() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        fun item(n: Int) = CatalogBrowseItem(imdbId = "tt00006%02d".format(n), id = "tt00006%02d".format(n), title = "Movie R$n")
        // Under Saved one item of the shelf passes; the shelf still has more pages.
        val shelf = mutableStateOf(CatalogShelf(id = "row-r", title = "Row R", type = "movie", items = listOf(item(1)), hasMore = true))
        var requests = 0
        activity.setContent {
            CatalogDiscoveryShelfRow(
                shelf = shelf.value,
                onSelectItem = {},
                onSeeAll = {},
                onLoadMore = {
                    requests++
                    shelf.value = shelf.value.copy(loadingMore = true)
                },
            )
        }
        rule.waitForIdle()
        // Each page the model fetches adds items the filter drops: loading ends, and the row is unchanged.
        repeat(3) {
            shelf.value = shelf.value.copy(loadingMore = false)
            rule.waitForIdle()
        }
        val wrong = mutableListOf<String>()
        if (requests != 0) wrong += "with no scroll the row asked for $requests pages"

        // A row that can scroll, with its end in view.
        shelf.value = shelf.value.copy(items = (1..6).map(::item), loadingMore = false)
        rule.waitForIdle()
        val row = rule.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.HorizontalScrollAxisRange)).onFirst()
        fun atEnd(): Boolean = row.fetchSemanticsNode().config[SemanticsProperties.HorizontalScrollAxisRange]
            .let { it.value() >= it.maxValue() }
        // A held drag: one request. Pages complete while the finger stays down and the filter drops what they add;
        // neither that nor further movement in the same drag asks again.
        val held = requests
        row.performTouchInput {
            down(center)
            repeat(6) { moveBy(Offset(-40f, 0f)) }
        }
        rule.waitForIdle()
        if (requests != held + 1) wrong += "a held drag asked for ${requests - held} pages, not 1"
        repeat(3) {
            shelf.value = shelf.value.copy(loadingMore = false)
            rule.waitForIdle()
        }
        row.performTouchInput { moveBy(Offset(-40f, 0f)) }
        rule.waitForIdle()
        if (requests != held + 1) wrong += "the held drag asked ${requests - held - 1} more times after its page landed"
        row.performTouchInput {
            advanceEventTime(1_000)
            up()
        }
        rule.waitForIdle()

        // A fling: the page lands while the row is still gliding, and the glide does not ask again.
        shelf.value = shelf.value.copy(loadingMore = false)
        rule.waitForIdle()
        val flung = requests
        rule.mainClock.autoAdvance = false
        row.performTouchInput { swipeLeft(durationMillis = 100) }
        rule.mainClock.advanceTimeByFrame()
        val glideFrom = row.fetchSemanticsNode().config[SemanticsProperties.HorizontalScrollAxisRange].value()
        shelf.value = shelf.value.copy(loadingMore = false)
        rule.mainClock.autoAdvance = true
        rule.waitForIdle()
        val glideTo = row.fetchSemanticsNode().config[SemanticsProperties.HorizontalScrollAxisRange].value()
        if (glideTo <= glideFrom) wrong += "the fling did not glide on after its page landed"
        if (requests != flung + 1) wrong += "a fling asked for ${requests - flung} pages, not 1"

        // At the end: a page that adds no visible titles, then a new swipe asks for exactly one more.
        repeat(3) {
            if (!atEnd()) {
                shelf.value = shelf.value.copy(loadingMore = false)
                row.performTouchInput { swipeLeft() }
                rule.waitForIdle()
            }
        }
        if (!atEnd()) wrong += "the row never reached its end"
        shelf.value = shelf.value.copy(loadingMore = false)
        rule.waitForIdle()
        val atTheEnd = requests
        row.performTouchInput { swipeLeft() }
        rule.waitForIdle()
        if (requests != atTheEnd + 1) wrong += "a new swipe at the end asked for ${requests - atTheEnd} pages, not 1"

        // That page added nothing, so the model ends paging (hasMore = false); further swipes ask for nothing.
        shelf.value = shelf.value.copy(loadingMore = false, hasMore = false)
        rule.waitForIdle()
        val ended = requests
        row.performTouchInput { swipeRight() }
        row.performTouchInput { swipeLeft() }
        rule.waitForIdle()
        if (requests != ended) wrong += "after an empty page the row asked for ${requests - ended} more"
        assertTrue("The shelf row pages wrongly:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    @Test fun onThisPhoneAgreesWithOnDeviceAndHere() {
        // Saved here and kept, saved here only, partly cached, not here, and a show with one of two episodes here.
        val titles = listOf(
            listOf(entry("p", "imdb:tt0000401", "Movie P", local = true, pinned = true)),
            listOf(entry("l", "imdb:tt0000402", "Movie L", local = true)),
            listOf(entry("q", "imdb:tt0000403", "Movie Q", local = false).copy(cachedBytes = 500_000L)),
            listOf(entry("n", "imdb:tt0000404", "Movie N", local = false)),
            listOf(
                entry("h1", "imdb:tt0000501:s01e01", "Show H", local = true),
                entry("h2", "imdb:tt0000501:s01e02", "Show H", local = false),
            ),
        )
        start(titles.flatten())
        val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("My list")
        rule.onAllNodes(tab).onFirst().performClick()
        rule.waitForIdle()
        val wrong = mutableListOf<String>()
        if (!exists(hasText("On this phone"))) {
            wrong += "My list has no On this phone chip"
        } else {
            rule.onAllNodes(hasText("On this phone")).onFirst().performClick()
            rule.waitForIdle()
            for (files in titles) {
                val title = files.first().title
                val onDevice = files.all { resolveEntryOriginLabel(it, null) == "On device" }
                val saved = files.all { isSaved(it) }
                val listed = reveal(hasText(title))
                if (onDevice != saved) wrong += "$title: the title page says ${if (onDevice) "On device" else "not on device"}, isSaved says $saved"
                if (listed != onDevice) {
                    wrong += "$title: On this phone ${if (listed) "lists it" else "leaves it out"}, but the title page says ${if (onDevice) "On device" else "not on device"}"
                }
            }
        }
        assertTrue("On this phone disagrees with On device:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    @Test fun everyOwnedVideoIsInMyListWhateverItsId() {
        val owned = listOf(
            entry("m1", "imdb:tt0000601", "Movie Matched", local = true),
            entry("m2", "clip:0123456789abcdef", "Movie Unmatched", local = true),
            entry("m3", "imdb:tt0000603", "Movie Private", local = true).copy(isPrivate = true, locked = true),
            entry("m4", "imdb:tt0000604", "Movie Twice", local = true),
        )
        // A followed channel's larger version of a film this phone holds.
        val other = entry("m4-other", "imdb:tt0000604", "Movie Twice", local = false).copy(size = 9_000_000L)
        start(owned + other)
        val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasText("My list")
        rule.onAllNodes(tab).onFirst().performClick()
        rule.waitForIdle()
        for (chip in listOf("All", "On this phone")) {
            tapControl(chip)
            for (e in owned) assertTrue("My list, $chip leaves out ${e.title}", reveal(hasText(e.title)))
        }
    }

    @Test fun onlineTitlesFollowTheLibrarysSavedRule() {
        // Trending titles carry their own card text, so only the trending card can match it.
        fun trending(imdb: String, title: String) = CinemaDiscoverItem(
            imdbId = imdb, kind = "movie", title = title, year = "", rating = "", runtime = "", genres = emptyList(),
            description = "", posterUrl = "", backdropUrl = "", cast = emptyList(),
        )
        val model = start()
        model.cinemaDiscoverData.value = CinemaDiscoverData(
            genre = "",
            movies = listOf(trending("tt0000102", "Trending: Movie B"), trending("tt0000999", "Trending: Movie Z")),
        )
        rule.waitForIdle()
        val wrong = mutableListOf<String>()
        if (!reveal(hasText("Trending: Movie Z"))) wrong += "Watch › Home shows no Trending Movies without Saved"

        model.watchSavedOnly.value = true
        rule.waitForIdle()
        // Movie B is saved in the library; the trending Movie B is the same title, so Saved keeps both.
        if (!reveal(hasText("Movie B"))) wrong += "Saved hides the saved library title Movie B"
        if (!reveal(hasText("Trending: Movie B"))) wrong += "Saved hides trending Movie B, though the library has it saved"
        if (reveal(hasText("Trending: Movie Z"))) wrong += "Saved shows trending Movie Z, which nothing here saves"
        if (exists(hasText(SAVED_EMPTY))) wrong += "Saved says nothing is saved while it lists saved titles"

        // Nothing saved anywhere: Saved hides every trending title and says so.
        model.entries.value = ENTRIES.map { it.copy(local = false) }
        rule.waitForIdle()
        if (reveal(hasText("Trending: Movie B"))) wrong += "Saved shows trending Movie B after the library copy is gone"
        if (!reveal(hasText(SAVED_EMPTY))) wrong += "Saved lists nothing but shows no empty state"
        assertTrue("Online titles disagree with Saved:\n" + wrong.joinToString("\n"), wrong.isEmpty())
    }

    @Test fun backFromATitleKeepsSeeAllsOrderAndScroll() {
        // Enough films that See all's grid scrolls.
        val more = (1..12).map { i -> entry("movie-x$i", "imdb:tt00003${"%02d".format(i)}", "Movie X$i", local = false, year = "${1990 + i}") }
        val model = start(ENTRIES + more)
        open(SEE_ALL_MOVIES, "Movies")
        tapControl("Year")
        rule.onNode(hasTestTag(SEE_ALL_GRID)).performTouchInput { swipeUp() }
        rule.waitForIdle()
        val scrolled = gridScroll()
        assertTrue("See all did not scroll", scrolled > 0f)
        rule.onAllNodes(hasAnyAncestor(hasTestTag(SEE_ALL_GRID)) and hasClickAction()).onFirst()
            .performSemanticsAction(SemanticsActions.OnClick)
        rule.waitForIdle()
        assertTrue("a See all poster did not open its title", model.screen.value is Screen.TitleDetail)
        back()
        val wrong = mutableListOf<String>()
        if (!exists(hasText("Year") and isSelected())) wrong += "Back from a title reset See all's order away from Year"
        val now = gridScroll()
        if (abs(now - scrolled) > 0.5f) wrong += "Back from a title moved See all's scroll from $scrolled to $now"
        assertTrue("See all forgot its place:\n" + wrong.joinToString("\n"), wrong.isEmpty())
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

    private fun start(entries: List<Entry> = ENTRIES): AppModel {
        val app = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val activity = app.get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        model.settings.value = model.settings.value.copy(sources = listOf(SourceSpec(CHANNEL, alias = "Video channel A")))
        model.entries.value = entries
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

    private fun gridScroll(): Float =
        rule.onNode(hasTestTag(SEE_ALL_GRID)).fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()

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
        const val SAVED_MARK = "Saved on this device"
        const val SAVED_EMPTY = "Nothing here is saved on this device."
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
