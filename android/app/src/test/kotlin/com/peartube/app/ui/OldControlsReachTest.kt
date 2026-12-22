package com.peartube.app.ui

import android.app.Application
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import com.peartube.app.AppModel
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.canonicalSongId
import com.peartube.app.CinemaDiscoverData
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.FavoriteArtistRecord
import com.peartube.app.MUSIC_MOODS
import com.peartube.app.MusicDiscoverData
import com.peartube.app.MusicMeta
import com.peartube.app.SavedSongRecord
import com.peartube.app.Screen
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.SuggestedAlbum
import com.peartube.app.SuggestedArtist
import com.peartube.app.SuggestedSong
import com.peartube.app.VaultStatus
import com.peartube.app.WatchFilter
import com.peartube.app.WatchProgress
import com.peartube.app.player.PlayerHost
import com.peartube.shared.CatalogShelf
import com.peartube.shared.CatalogShelfLogic
import com.peartube.shared.RecentWatchEntry
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.job
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertNotNull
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
import kotlinx.coroutines.CancellationException
import java.time.Instant

/**
 * Every destination and control of today's app (origin/main) is still reachable from the four rooms within two
 * taps. Each row starts a fresh app on its first room, taps its way from the bar, and checks the place opened or
 * the control is on screen (scrolling is not a tap). A row may take three taps only with a reason.
 *
 * Rows for enum-backed controls are keyed by the enum's name; [everyOldControlHasARow] reads each enum's values by
 * name, so a value with no row fails. Values that this PR removed are listed in [REMOVED_VALUES].
 * Controls with no enum behind them were found by grepping the composables on origin/main for click handlers
 * (`clickable`, `onClick`, `SearchQuickJumpChip`, `UtilityFourUpRow`, `TopCircleButton`, `TopStatusPill`).
 *
 * The same walk checks content: every shelf of main's Home, Listen › For You and WatchScreen still shows its items
 * in a room, with one library that holds music and video channels ([shelfRows], [fillShelves]).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class OldControlsReachTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val models = mutableListOf<AppModel>()

    @After fun dispose() {
        models.forEach(::release)
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    @Test fun everyOldControlHasARow() {
        val ids = rows.map { it.id }.toSet()
        val missing = ENUMS.flatMap { (name, className) ->
            (enumNames(className) + REMOVED_VALUES[name].orEmpty()).map { "$name.$it" }
        }.filterNot { it in ids } +
            MUSIC_MOODS.map { "Mood.${it.id}" }.filterNot { it in ids } +
            CatalogShelfLogic.DISCOVER_GENRES.map { "Genre.${it.second}" }.filterNot { it in ids } +
            roomTabIds().filterNot { it in ids }
        assertTrue("every old control has a row; missing: $missing", missing.isEmpty())
    }

    @Test fun everyOldControlIsReachableWithinTwoTaps() {
        val failures = walkAll(rows)
        assertTrue(
            "${failures.size} of ${rows.size} old controls are not reachable from the rooms within 2 taps:\n" +
                failures.joinToString("\n"),
            failures.isEmpty(),
        )
    }

    /**
     * Every shelf the old Home (in each of its scopes), Listen › For You, and the Watch, Library and Discover rooms
     * (all three drew WatchScreen) built is keyed in the source with `item(key = …)` / `items(…, key = { "prefix…" })`.
     * This reads those keys from the composables, so a shelf with no row fails here.
     */
    @Test fun everyOldShelfHasARow() {
        val ids = shelfRows.map { it.id }
        val missing = (shelfKeys() + BASE_SHELF_KEYS).map { INNER_KEYS[it] ?: it }
            .filterNot { key -> ids.any { it == "Shelf.$key" || it.startsWith("Shelf.$key#") } }
        assertTrue("every old shelf has a row; missing: $missing", missing.isEmpty())
    }

    /**
     * With one library that holds music and video channels, songs, films, shows, clips, history and the online
     * shelves, every old shelf shows the same items in a room.
     */
    @Test fun everyOldShelfShowsItsItemsInARoom() {
        val failures = walkAll(shelfRows)
        assertTrue(
            "${failures.size} of ${shelfRows.size} old shelves lost items in the rooms:\n" + failures.joinToString("\n"),
            failures.isEmpty(),
        )
    }

    private fun walkAll(rows: List<Reach>): List<String> {
        // Refused as a cancellation, so a composable that asks for cover art stops quietly instead of crashing.
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        return rows.mapNotNull { row ->
            val taps = row.steps.size + (if (row.then != null) 1 else 0)
            val allowed = if (row.why3 != null) 3 else 2
            if (taps > allowed) return@mapNotNull "${row.id}: takes $taps taps"
            runCatching { walk(row) }.exceptionOrNull()?.let {
                if (it !is AssertionError) it.printStackTrace()
                "${row.id}: ${it.message?.lineSequence()?.first()}"
            }
        }
    }

    // ---- The walk ----

    private fun walk(row: Reach) {
        val app = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val model = start(row, app.get())
        try {
            row.steps.forEachIndexed { index, step -> tap(step, "${row.id} tap ${index + 1}") }
            check(row.goal, model)
            row.then?.let { (step, goal) ->
                // A sheet that the test window cannot draw (material3's modal sheet needs app resources) is checked
                // before the next frame, then closed again.
                val reset = (goal as? Goal.State)?.reset
                tap(step, "${row.id} tap ${row.steps.size + 1}", settle = reset == null)
                check(goal, model)
                reset?.invoke(model)
            }
        } finally {
            // Close this row's app, so the next row's checks see only its own screen.
            app.pause().stop().destroy()
            models.remove(model)
            release(model)
        }
    }

    private fun start(row: Reach, activity: ComponentActivity): AppModel {
        // A Shuffle row starts playback; what it saves (queue, recents) must not change the next row's screens.
        activity.filesDir.listFiles()?.forEach { it.deleteRecursively() }
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        if (row.withLibrary) {
            model.entries.value = catalogEntries + NEUTRAL_TRACK
            model.musicDiscoverData.value = NEUTRAL_SONGS
        }
        row.setUp(model)
        val host = PlayerHost(activity)
        activity.setContent { App(model, host) }
        rule.waitForIdle()
        return model
    }

    private fun tap(step: Step, where: String, settle: Boolean = true) {
        val node = when (step) {
            is Step.Bar -> {
                val bar = barTab(step.label)
                // A loaded CI runner can draw the first frame late; give the bar a few seconds before judging it.
                runCatching { rule.waitUntil(BAR_WAIT_MS) { exists(bar) } }
                assertTrue("$where: the bar has no ${step.label}", exists(bar))
                rule.onAllNodes(bar).onFirst()
            }
            is Step.Tab -> {
                val tab = headerTab(step.label)
                assertTrue("$where: the room has no ${step.label} tab", exists(tab))
                rule.onAllNodes(tab).onFirst()
            }
            is Step.Press -> {
                val control = control(step.label)
                assertTrue("$where: no ${step.label} on screen", reveal(control, null))
                rule.onAllNodes(control).onFirst()
            }
            is Step.PressNamed -> {
                val control = control(step.label) or hasContentDescription(step.label)
                assertTrue("$where: no ${step.label} on screen", reveal(control, null))
                rule.onAllNodes(control).onFirst()
            }
            Step.More -> rule.onNode(hasTestTag(ContractIds.navMenu))
            is Step.Type -> {
                assertTrue("$where: no search field", exists(hasSetTextAction()))
                rule.onAllNodes(hasSetTextAction()).onFirst().performTextReplacement(step.text)
                rule.waitForIdle()
                return
            }
        }
        node.performClick()
        if (settle) rule.waitForIdle()
    }

    private fun check(goal: Goal, model: AppModel) {
        when (goal) {
            is Goal.Opens -> {
                assertTrue("${goal.room} is not open", exists(hasText(goal.room) and isHeading()))
                goal.tab?.let { assertTrue("${goal.room} › $it is not open", exists(headerTab(it) and isSelected())) }
            }
            is Goal.Shows -> assertTrue(
                "${goal.label} is not on screen",
                reveal(
                    control(goal.label),
                    goal.group?.let { labels -> hasScrollAction() and hasAnyDescendant(labels.map(::hasText).reduce { a, b -> a or b }) },
                ),
            )
            is Goal.Described -> assertTrue("nothing reads \"${goal.text}\"", exists(hasContentDescription(goal.text, substring = true)))
            is Goal.ShowsAll -> {
                val missing = goal.labels.filterNot { reveal(hasText(it), null) }
                assertTrue("not shown: ${missing.joinToString()}", missing.isEmpty())
            }
            is Goal.State -> assertTrue("${goal.what} did not happen", goal.holds(model))
            is Goal.NotOnMain -> Unit
        }
    }

    /** Brings [target] on screen by scrolling, first the row that holds it when [row] is given. */
    private fun reveal(target: SemanticsMatcher, row: SemanticsMatcher?): Boolean {
        if (exists(target)) return true
        val containers = rule.onAllNodes(hasScrollAction())
        if (row != null) {
            for (i in containers.fetchSemanticsNodes().indices) {
                if (exists(row)) break
                runCatching { containers[i].performScrollToNode(hasAnyDescendant(row) or row) }
            }
            if (exists(row)) runCatching { rule.onAllNodes(row).onLast().performScrollToNode(target) }
        } else {
            for (i in containers.fetchSemanticsNodes().indices) {
                if (exists(target)) break
                runCatching { containers[i].performScrollToNode(target) }
            }
        }
        rule.waitForIdle()
        return exists(target)
    }

    private fun exists(matcher: SemanticsMatcher) = rule.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()

    private val tabRole = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)
    private fun barTab(label: String) = tabRole and hasContentDescription(label)
    private fun headerTab(label: String) = tabRole and hasText(label) and !hasContentDescription(label)
    private fun control(label: String) = hasText(label) and !hasContentDescription(label) and !isHeading()

    // AppModel.onCleared only unregisters the receiver; release the worker as in LanTvDiscoveryModelTest.
    private fun release(model: AppModel) {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        // A room save inside AtomicFile can outlive cancellation and race the next row's onboarding read.
        val modelJob = (model.field("scope") as CoroutineScope).coroutineContext.job
        modelJob.cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        // Children on Dispatchers.Main need the paused looper to finish cancellation.
        rule.waitUntil {
            if (!modelJob.isCompleted) shadowOf(Looper.getMainLooper()).idle()
            modelJob.isCompleted
        }
    }

    // ---- The table ----

    private sealed interface Step {
        /** A room on the bar. */
        data class Bar(val label: String) : Step
        /** A tab under the room's name. */
        data class Tab(val label: String) : Step
        /** Any other control with this text. */
        data class Press(val label: String) : Step
        /** A control with this text or TalkBack name: main drew some as text buttons, the rooms as icons. */
        data class PressNamed(val label: String) : Step
        /** The ⋮ More button. */
        data object More : Step
        /** Typing a query counts as one tap. */
        data class Type(val text: String) : Step
    }

    private sealed interface Goal {
        data class Opens(val room: String, val tab: String? = null) : Goal
        /** [group]: the other labels of the scrolling row that holds it. */
        data class Shows(val label: String, val group: List<String>? = null) : Goal
        data class Described(val text: String) : Goal
        class State(val what: String, val reset: ((AppModel) -> Unit)? = null, val holds: (AppModel) -> Boolean) : Goal
        /** Every one of these texts (a shelf's title and its items) is on screen, after scrolling. */
        data class ShowsAll(val labels: List<String>) : Goal
        /** Nothing in the app on main showed this, so there is nothing to keep reachable. */
        data class NotOnMain(val why: String) : Goal
    }

    private class Reach(
        val id: String,
        val steps: List<Step>,
        val goal: Goal,
        val then: Pair<Step, Goal>? = null,
        /** Why this row needs a third tap. */
        val why3: String? = null,
        val withLibrary: Boolean = true,
        val setUp: (AppModel) -> Unit = {},
    )

    private val music = Step.Bar("Music")
    private val watch = Step.Bar("Watch")
    private val creators = Step.Bar("Creators")
    private val search = Step.Bar("Search")
    private val musicLibrary = listOf(music, Step.Tab("Library"))
    private val myList = listOf(watch, Step.Tab("My list"))
    private val query = listOf(search, Step.Type("ab"))
    private val musicHome = Goal.Shows("Quick Picks")

    private val rows: List<Reach> by lazy {
        buildList {
            // Rooms on main: Home, Listen, Watch, Discover, Library, Search; and the new Music and Creators.
            add(Reach("Room.Home", listOf(music), Goal.Opens("Music", "Home")))
            add(Reach("Room.Music", listOf(music), Goal.Opens("Music", "Home")))
            add(Reach("Room.Listen", musicLibrary, Goal.Opens("Music", "Library")))
            add(Reach("Room.Watch", listOf(watch), Goal.Opens("Watch", "Home")))
            // On main the Discover and Library rooms both drew WatchScreen.
            add(Reach("Room.Discover", listOf(watch), Goal.Opens("Watch", "Home")))
            add(Reach("Room.Library", myList, Goal.Opens("Watch", "My list")))
            add(Reach("Room.Creators", listOf(creators), Goal.Opens("Creators", "Feed")))
            add(Reach("Room.Search", listOf(search), Goal.Opens("Search")))

            // Each room's tabs.
            for ((room, tabs) in listOf("Music" to listOf("Home", "Library"), "Watch" to listOf("Home", "My list"), "Creators" to listOf("Feed", "Following"))) {
                tabs.forEachIndexed { index, tab ->
                    val steps = if (index == 0) listOf(Step.Bar(room)) else listOf(Step.Bar(room), Step.Tab(tab))
                    add(Reach("Tab.$room.$tab", steps, Goal.Opens(room, tab)))
                }
            }

            // Home's scope pills on main: All · Music · Liked · Watch.
            add(Reach("HomeScope.All", listOf(music), musicHome))
            add(Reach("HomeScope.Music", listOf(music), musicHome))
            add(Reach("HomeScope.Liked", musicLibrary, Goal.Shows("Liked")))
            add(Reach("HomeScope.Watch", listOf(watch), Goal.Opens("Watch", "Home")))

            // Listen's tabs on main: For You · Liked · Albums · Artists · Tracks.
            add(Reach("ListenTab.ForYou", listOf(music), musicHome))
            for (tab in listOf("Liked", "Albums", "Artists", "Tracks")) add(Reach("ListenTab.$tab", musicLibrary, Goal.Shows(tab)))
            // Listen's "Saved on device" chip on main is Music › Library's On this phone view.
            add(
                Reach(
                    "Listen.Saved on device", musicLibrary, Goal.Shows("On this phone"),
                    then = Step.Press("On this phone") to Goal.State("the songs on this phone") { it.listenSavedOnly.value },
                    why3 = "main's chip sat inside the Listen room; it is now a chip inside Music › Library",
                ),
            )
            add(
                Reach(
                    "Listen.Shuffle all", musicLibrary, Goal.Shows("Shuffle all"),
                    then = Step.Press("Shuffle all") to Goal.State("shuffle the library") {
                        it.musicState.value.run { shuffle && sourceLabel == "Library" && queue.isNotEmpty() }
                    },
                    why3 = "two taps reach the Library; the third starts shuffled playback",
                ),
            )
            // The album and artist pages keep main's Play, Shuffle and More options.
            for ((page, opener) in listOf("Album" to "Album B", "Artist" to "Band B")) {
                val toPage = listOf(music, Step.Press(opener))
                add(Reach("$page.Play", toPage, Goal.Shows("Play"), withLibrary = false, setUp = ::fillShelves))
                add(Reach(
                    "$page.Shuffle", toPage, Goal.Shows("Play"), withLibrary = false, setUp = ::fillShelves,
                    then = Step.PressNamed("Shuffle") to Goal.State("shuffle the page's songs") {
                        it.musicState.value.shuffle && it.musicState.value.queue.isNotEmpty()
                    },
                    why3 = "two taps reach the page; the third starts shuffled playback",
                ))
                add(Reach("$page.More options", toPage, Goal.Described("More options"), withLibrary = false, setUp = ::fillShelves))
            }

            // The Quick Picks moods (Listen › For You on main): each opens its picks.
            for (mood in MUSIC_MOODS) {
                add(
                    Reach(
                        "Mood.${mood.id}", listOf(music), Goal.Shows(mood.label, group = MUSIC_MOODS.map { it.label }),
                        then = Step.Press(mood.label) to Goal.State("the ${mood.label} picks") { it.musicDiscoverMood.value == mood.id },
                    ),
                )
            }

            // Watch's filters on main: All · Movies · TV Shows · Creators · Clips, and the Saved pill.
            val filters = listOf("All" to "All", "Movies" to "Movies", "Series" to "TV Shows", "Clips" to "Clips")
            for ((name, label) in filters) {
                add(Reach("WatchFilter.$name", listOf(watch), Goal.Shows(label, group = filters.map { it.second })))
            }
            add(Reach("WatchFilter.Creators", listOf(creators), Goal.Opens("Creators", "Feed")))
            add(Reach("Watch.Saved", listOf(watch), Goal.Shows("Saved", group = filters.map { it.second })))
            // The genre chips under Movies and TV Shows.
            for ((_, label) in CatalogShelfLogic.DISCOVER_GENRES) {
                add(
                    Reach(
                        "Genre.$label", listOf(watch, Step.Press("Movies")),
                        Goal.Shows(label, group = CatalogShelfLogic.DISCOVER_GENRES.drop(1).map { it.second }),
                    ),
                )
            }

            // LibraryScreen's pills on main: Movies · TV Shows · Music · Videos, its sort and its Saved pill.
            for ((name, label) in listOf("Movies" to "Movies", "Series" to "TV Shows", "Videos" to "Videos")) {
                add(Reach("LibrarySubTab.$name", myList, Goal.Shows(label)))
            }
            add(Reach("LibrarySubTab.Music", musicLibrary, Goal.Opens("Music", "Library")))
            add(Reach("CinemaGridSort.Title", myList, Goal.Shows("A–Z")))
            add(Reach("CinemaGridSort.Year", myList, Goal.Shows("Year")))
            add(Reach("MyList.Saved", myList, Goal.Shows("Saved")))
            // My list's state chips (design at-6) beside Saved.
            add(Reach("MyList.OnPhone", myList, Goal.Shows("On this phone")))
            add(Reach("MyList.Watched", myList, Goal.Shows("Watched")))
            // Watch › Home › See all (design at-8) and its four orders.
            for (sort in listOf("Recently added", "A to Z", "Year", "Not watched")) {
                add(Reach("SeeAll.$sort", listOf(watch, Step.Press("See all")), Goal.Shows(sort)))
            }

            // Listen › Tracks sort menu: the row reaches its Sort button, which opens the six orders.
            for (sort in listOf("LibraryOrder", "Title", "Artist", "Album", "Quality", "Size")) {
                add(Reach("TrackSort.$sort", musicLibrary, Goal.Shows("Tracks"), then = Step.Press("Tracks") to Goal.Shows("Sort"), why3 = TRACKS_WHY))
            }

            // Search: its scopes after a query, the source toggles in Sources, and the quick jumps.
            for ((name, label) in listOf(
                "Top" to "All", "MoviesTv" to "Movies & TV", "Videos" to "Videos", "Music" to "Music",
                "Lossless" to "Lossless", "Creators" to "Creators", "Library" to "Library", "Sources" to "Sources", "Relays" to "Relays",
            )) {
                add(Reach("SearchScope.$name", query, Goal.Shows(label)))
            }
            for (source in listOf("Soulseek", "YouTube", "SoundCloud", "Rumble")) {
                add(Reach("SearchSource.$source", query + Step.Press("Sources"), Goal.Shows(source), why3 = SOURCES_WHY))
            }
            add(Reach("DiscoverTab.Cinema", listOf(search, Step.Press("Browse Movies & TV")), Goal.Opens("Watch", "Home")))
            add(Reach("DiscoverTab.Music", listOf(search, Step.Press("Browse Music")), Goal.Opens("Music", "Home")))
            add(Reach("DiscoverTab.All", emptyList(), Goal.NotOnMain(DISCOVER_WHY)))
            add(Reach("DiscoverTab.Videos", emptyList(), Goal.NotOnMain(DISCOVER_WHY)))
            add(Reach("Search.Soulseek · Lossless", listOf(search), Goal.Shows("Soulseek · Lossless")))
            add(Reach("Search.Paste link or scan QR", listOf(search), Goal.Shows("Paste link or scan QR")))

            // The utility tray on main (TVs · Add Link · Node · Settings), now the ⋮ More sheet.
            val tvs = Goal.State("the TVs sheet", reset = { it.showTvsDialog.value = false }) { it.showTvsDialog.value }
            val addLink = Goal.State("the Add a link sheet", reset = { it.showAddSheet.value = false }) { it.showAddSheet.value }
            val settings = Goal.State("Settings") { it.screen.value == Screen.Settings }
            // Sharing opens the node sheet (a material3 modal sheet the test window cannot draw);
            // RoomsCaptureTest asserts that More › Sharing opens it.
            add(Reach("Tray.TVs", listOf(Step.More), Goal.Shows("TVs"), then = Step.Press("TVs") to tvs))
            add(Reach("Tray.Add Link", listOf(Step.More), Goal.Shows("Add a link"), then = Step.Press("Add a link") to addLink))
            add(Reach("Tray.Node", listOf(Step.More), Goal.Shows("Sharing")))
            add(Reach("Tray.Settings", listOf(Step.More), Goal.Shows("Settings"), then = Step.Press("Settings") to settings))
            add(Reach("More.Downloads", listOf(Step.More), Goal.Shows("DOWNLOADS")))

            // Main's room header: the status pill (opens the node sheet) and the vault lock.
            add(Reach("Header.Status", emptyList(), Goal.Described("Swarm status")))
            add(
                Reach("Header.Lock", emptyList(), Goal.Described("Lock vault"), setUp = { it.vaultStatus.value = VaultStatus(configured = true, locked = false) }),
            )

            // Home with nothing in the library: Find media and Add link.
            add(Reach("Home.Find media", listOf(music), Goal.Shows("Find media"), then = Step.Press("Find media") to Goal.Opens("Search"), withLibrary = false))
            add(Reach("Home.Add link", listOf(music), Goal.Shows("Add link"), then = Step.Press("Add link") to addLink, withLibrary = false))

            // Main's Follow a channel button (Watch › Creators).
            add(Reach("Creators.Follow", listOf(creators, Step.Tab("Following")), Goal.Shows("Follow")))
        }
    }

    private fun roomTabIds(): List<String> {
        val nav = runCatching { Class.forName("com.peartube.app.RoomNav").getField("INSTANCE").get(null) }.getOrNull()
        assertNotNull("the rooms have their navigation rules", nav)
        val tabs = nav!!.javaClass.methods.single { it.name == "tabs" }
        val roomClass = Class.forName("com.peartube.app.Room")
        return roomClass.enumConstants!!.flatMap { room ->
            @Suppress("UNCHECKED_CAST")
            (tabs.invoke(nav, room) as List<String>).map { "Tab.${(room as Enum<*>).name}.$it" }
        }
    }

    private fun enumNames(className: String): List<String> =
        Class.forName(className).enumConstants!!.map { (it as Enum<*>).name }

    /** The relay catalog entries behind the library, checked on load like the capture fixtures. */
    private val catalogEntries: List<Entry> by lazy {
        val entries = JSONObject(FIXTURE).getJSONArray("entries")
        List(entries.length()) { i ->
            val entry = entries.getJSONObject(i)
            val values = entry.keys().asSequence().filter { it != "kind" }.associateWith { entry.getJSONObject(it) }
            for ((name, value) in values) {
                assertTrue("$name says where it came from", value.optString("source").isNotBlank())
                Instant.parse(value.getString("measuredAt"))
                assertTrue("$name is settled", value.optString("state") == "settled")
            }
            fun v(name: String) = values.getValue(name).get("value")
            val id = v("id") as String
            Entry(
                key = id, id = id, title = v("title") as String, size = (v("size") as Number).toLong(), sha256 = "sha-$i",
                local = true, streamUrl = "", sourceKind = "channel",
                season = values["season"]?.getInt("value"), episode = values["episode"]?.getInt("value"),
            )
        }
    }

    // ---- Shelves ----

    private fun shelf(key: String, steps: List<Step>, vararg labels: String, why3: String? = null, setUp: (AppModel) -> Unit = ::fillShelves) =
        Reach("Shelf.$key", steps, Goal.ShowsAll(labels.toList()), why3 = why3, withLibrary = false, setUp = setUp)

    private fun noContent(key: String, why: String) = Reach("Shelf.$key", emptyList(), Goal.NotOnMain(why), withLibrary = false)

    private val toMusicHome = listOf(music)
    private val toWatchHome = listOf(watch)

    /**
     * One row per shelf on main, keyed by its LazyColumn key; `#part` splits a shelf whose items now sit in two
     * rooms. Items come from [fillShelves]. On main, Home's default scope was All (music and video shelves together).
     */
    private val shelfRows: List<Reach> = listOf(
        // Home (scopes All, Music, Watch, Liked).
        shelf("home-editorial-stage", toWatchHome, "Movie 1"),
        noContent("home-scope-pills", "the scope pills are controls; they became the rooms (rows HomeScope.* and Room.Home)"),
        shelf("home-global-radio-hero", toMusicHome, "Global Radio"),
        shelf("home-fast-music-launch", toMusicHome, "Recent Song 1"),
        noContent("home-resume-music", "drawn only while the player holds a song paused for a video, a player state " +
            "this test cannot set; Music › Home draws the same band under the same condition"),
        shelf("home-quick-grid", toMusicHome, "Liked Songs"),
        shelf("home-cinema-seat-watch", toWatchHome, "Keep watching", "Movie 1"),
        shelf("home-cinema-seat", toWatchHome, "Keep watching", "Movie 1"),
        // Scope All showed every followed channel's latest item: albums stay on Music, videos are Creators › Feed.
        shelf("home-the-porch#music", toMusicHome, "From People You Follow", "Band B · Album", "Album B"),
        shelf("home-the-porch#video", listOf(creators), "Latest from channels you follow", "Video channel A · Video", "Clip 1"),
        shelf("home-jump-back-in", toMusicHome, "JUMP BACK IN", "Album B") {
            fillShelves(it)
            it.recentSongs.value = listOf(SavedSongRecord(id = "recent-b1", title = "Song B1", artist = "Band B", entryKey = "band-b-1"))
        },
        shelf("home-albums-you-like", toMusicHome, "Albums you like", "No liked albums yet. Tap the heart on a song."),
        shelf("home-albums-you-like#liked", toMusicHome, "Albums you like", "Album B") {
            fillShelves(it)
            it.likedSongs.value = listOf(SavedSongRecord(id = canonicalSongId("Song B1", "Band B"), title = "Song B1", artist = "Band B"))
        },
        shelf("home-quick-picks", toMusicHome, "Quick Picks", "Song 1"),
        shelf("home-listen-again", toMusicHome, "Listen Again", "Recent Song 1"),
        shelf("home-artists", toMusicHome, "Artists", "Artist C"),
        shelf("home-albums", toMusicHome, "Albums", "Album B", "Explore Album 1"),
        noContent("home-modality-divider", "a divider between Home's music and video halves; the halves are now rooms"),
        shelf("home-continue-watching", toWatchHome, "Keep watching", "Show 1"),
        shelf("home-cinema-spotlight", toWatchHome, "Movie 1") { fillShelves(it); it.watchHistory.value = emptyMap() },
        shelf("home-videos", toWatchHome, "Movie 1", "Show 1", "Clip 1"),
        shelf("home-recently-watched", toWatchHome, "Watched 1"),
        shelf("home-byw-", toWatchHome, "Because you watched Movie 1", "Similar Movie 1"),
        shelf("home-shelf-", toWatchHome, "Top Movies", "Shelf Movie 1"),
        shelf("home-discover-movies", toWatchHome, "Trending Movies", "Trending Movie 1") { fillShelves(it, catalogShelves = false) },
        shelf("home-discover-series", toWatchHome, "Popular TV Shows", "Popular Show 1") { fillShelves(it, catalogShelves = false) },
        shelf(
            "home-liked-scope", musicLibrary + Step.Press("Liked · 1"), "Liked Song 1",
            why3 = "the Library opens on Albums, where Shuffle all is; Liked is one chip away",
        ),
        // Listen › For You.
        shelf("listen-global-radio-hero", toMusicHome, "Global Radio"),
        shelf("listen-fast-launch", toMusicHome, "Recent Song 1"),
        shelf("listen-liked-hero", toMusicHome, "Liked Songs"),
        shelf(
            "listen-followed-artists", musicLibrary + Step.Press("Artists"), "Followed Artists", "Artist F",
            why3 = "Listen › For You was one tap on main; followed artists now sit in Music › Library › Artists",
        ),
        shelf("listen-quick-picks", toMusicHome, "Quick Picks", "Song 1"),
        shelf("listen-again", toMusicHome, "Listen Again", "Recent Song 1"),
        shelf("listen-artists-shelf", toMusicHome, "Artists", "Artist C"),
        shelf("listen-albums-shelf", toMusicHome, "Albums", "Album B"),
        shelf("listen-suggested-albums-shelf", toMusicHome, "Explore Album 1"),
        // WatchScreen (the Watch, Library and Discover rooms on main); now Watch › Home.
        noContent("saved-pill", "a filter control (row WatchFilter.* and the Saved pill rows)"),
        noContent("genre:", "a genre control (rows Genre.*)"),
        shelf("watch-editorial-hero", toWatchHome, "Shelf Movie 1") { fillShelves(it, videos = false) },
        shelf("watch-empty-recent-watches", toWatchHome, "Watched 1") { fillShelves(it, videos = false) },
        shelf("watch-empty-byw-", toWatchHome, "Because you watched Movie 1", "Similar Movie 1") { fillShelves(it, videos = false) },
        shelf("watch-empty-shelf-", toWatchHome, "Top Movies", "Shelf Movie 1") { fillShelves(it, videos = false) },
        shelf("watch-discover-loading", toWatchHome, "Loading movies & shows…") {
            fillShelves(it, videos = false, catalogShelves = false, cinema = false)
            it.cinemaDiscoverLoading.value = true
        },
        shelf("watch-discover-movies", toWatchHome, "Trending Movies", "Trending Movie 1") { fillShelves(it, videos = false, catalogShelves = false) },
        shelf("watch-discover-series", toWatchHome, "Popular TV Shows", "Popular Show 1") { fillShelves(it, videos = false, catalogShelves = false) },
        noContent("watch-grid-row-", EMBEDDED_WHY),
        noContent("embedded-clips-head", EMBEDDED_WHY),
        noContent("embedded-clip-", EMBEDDED_WHY),
        shelf("watch-featured-hero", toWatchHome, "Movie 1"),
        shelf("keep-watching", toWatchHome, "Keep watching", "Movie 1", "Show 1"),
        shelf("films-head", toWatchHome, "Movies", "Movie 1", "TV shows", "Show 1"),
        shelf("watch-movies", toWatchHome, "Movies", "Movie 1"),
        shelf("watch-series", toWatchHome, "TV shows", "Show 1"),
        shelf("watch-genre-row-", toWatchHome, "Genre Movie 1") { fillShelves(it); fillGenre(it, busy = false) },
        shelf("watch-genre-loading", toWatchHome, "Loading Action…") { fillShelves(it); fillGenre(it, busy = true) },
        shelf("clips-head", toWatchHome, "Clips", "Clip 1"),
        shelf("watch-recent-watches-tail", toWatchHome, "Watched 1"),
        shelf("watch-byw-", toWatchHome, "Because you watched Movie 1", "Similar Movie 1"),
        shelf("watch-shelf-", toWatchHome, "Top Movies", "Shelf Movie 1"),
        shelf("watch-discover-movies-tail", toWatchHome, "Trending Movies", "Trending Movie 1") { fillShelves(it, catalogShelves = false) },
        shelf("watch-discover-series-tail", toWatchHome, "Popular TV Shows", "Popular Show 1") { fillShelves(it, catalogShelves = false) },
    )

    /**
     * One library with a followed video channel, a followed band, a film, a show, songs, history and the online
     * shelves. All names are neutral test input.
     */
    private fun fillShelves(model: AppModel, videos: Boolean = true, catalogShelves: Boolean = true, cinema: Boolean = true) {
        fun Any.set(name: String, value: Any) {
            @Suppress("UNCHECKED_CAST")
            (javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this) as MutableStateFlow<Any>).value = value
        }
        model.settings.value = model.settings.value.copy(
            sources = listOf(SourceSpec("video-channel-a", alias = "Video channel A"), SourceSpec("band-b", alias = "Band B")),
        )
        fun entry(key: String, id: String, title: String, source: String = "", season: Int? = null, episode: Int? = null, music: MusicMeta? = null) =
            Entry(
                key = key, id = id, title = title, size = 1_000_000L, sha256 = "sha-$key", local = true, streamUrl = "",
                sourceKind = "channel", source = source, season = season, episode = episode, music = music,
            )
        val album = entry("band-b-1", "band-b-1", "Band B · Album B", "band-b", 1, 1, MusicMeta(title = "Song B1", artist = "Band B"))
        val films = listOf(
            entry("movie-1", "imdb:tt0000001", "Movie 1"),
            entry("show-1", "imdb:tt0000002:s01e01", "Show 1"),
            entry("clip-1", "clip-1", "Clip 1", "video-channel-a"),
        )
        model.entries.value = if (videos) films + album else listOf(album)
        if (videos) {
            model.watchHistory.value = mapOf(
                "movie-1" to WatchProgress("movie-1", "imdb:tt0000001", positionMs = 600_000L, durationMs = 6_000_000L, updatedAt = 2L),
                "show-1" to WatchProgress("show-1", "imdb:tt0000002:s01e01", positionMs = 300_000L, durationMs = 1_800_000L, updatedAt = 1L),
            )
        }
        model.likedSongs.value = listOf(SavedSongRecord(id = "liked-1", title = "Liked Song 1", artist = "Artist L"))
        model.recentSongs.value = listOf(SavedSongRecord(id = "recent-1", title = "Recent Song 1", artist = "Artist R"))
        model.favoriteArtists.value = listOf(FavoriteArtistRecord(name = "Artist F"))
        model.musicDiscoverData.value = NEUTRAL_SONGS.copy(
            albums = listOf(SuggestedAlbum(title = "Explore Album 1", artist = "Artist E", year = "", artUrl = "")),
            artists = listOf(SuggestedArtist(name = "Artist C", genre = "", artUrl = "")),
        )
        if (cinema) {
            fun item(id: String, kind: String, title: String) =
                CinemaDiscoverItem(id, kind, title, "", "", "", emptyList(), "", "", "", emptyList())
            model.cinemaDiscoverData.value = CinemaDiscoverData(
                genre = "", movies = listOf(item("tt0000011", "movie", "Trending Movie 1")),
                series = listOf(item("tt0000012", "series", "Popular Show 1")),
            )
        }
        model.set("_recentWatches", listOf(RecentWatchEntry(id = "rw-1", kind = "external", title = "Watched 1")))
        model.set(
            "_becauseYouWatchedShelves",
            listOf(CatalogShelf("byw-1", "Because you watched Movie 1", "movie", items = listOf(CatalogBrowseItem("tt0000031", "tt0000031", title = "Similar Movie 1")))),
        )
        if (catalogShelves) {
            model.set(
                "_homeCatalogShelves",
                listOf(CatalogShelf("top-movies", "Top Movies", "movie", items = listOf(CatalogBrowseItem("tt0000021", "tt0000021", title = "Shelf Movie 1")))),
            )
        }
    }

    /** Watch › Home under Movies with the Action chip on: one online genre title, or the grid still loading. */
    private fun fillGenre(model: AppModel, busy: Boolean) {
        fun AppModel.set(name: String, value: Any) {
            @Suppress("UNCHECKED_CAST")
            (javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this) as MutableStateFlow<Any>).value = value
        }
        model.watchFilter.value = WatchFilter.Movies
        model.set("_watchCatalogGenre", "Action")
        model.set("_watchCatalogGridBusy", busy)
        if (!busy) {
            model.set(
                "_watchCatalogGridItems",
                listOf(CatalogBrowseItem("tt0000051", "tt0000051", title = "Genre Movie 1", genres = listOf("Action"))),
            )
        }
    }

    /** The shelf keys in the composables that drew the old Home, Listen › For You and WatchScreen. */
    private fun shelfKeys(): Set<String> {
        val ui = File("src/main/kotlin/com/peartube/app/ui")
        fun part(file: String, from: String, to: Regex): String {
            val text = File(ui, file).readText()
            val start = text.indexOf(from)
            assertTrue("$file has $from", start >= 0)
            val end = to.find(text, start + from.length)?.range?.first ?: text.length
            return text.substring(start, end)
        }
        val topLevelFun = Regex("\n(private |internal )?fun ")
        val sources = listOf(
            part("HomeScreen.kt", "\nfun HomeScreen(", topLevelFun),
            part("ListenScreens.kt", "ListenTab.ForYou -> {", Regex("ListenTab\\.Liked -> \\{")),
            part("WatchScreens.kt", "\nfun WatchScreen(", topLevelFun),
        ).joinToString("\n")
        val literal = Regex("""item\(key = "([^"$]+)"\)""").findAll(sources).map { it.groupValues[1] }
        val prefixed = Regex("""key = \{[^}"]*"([a-z:-]+)\$""").findAll(sources).map { it.groupValues[1] }
        return (literal + prefixed).toSet()
    }

    private companion object {
        /** The shelf keys of origin/main's Home and WatchScreen, so a shelf this PR removed still needs a row. */
        val BASE_SHELF_KEYS = listOf(
            "home-editorial-stage", "home-scope-pills", "home-global-radio-hero", "home-fast-music-launch",
            "home-resume-music", "home-quick-grid", "home-cinema-seat-watch", "home-the-porch", "home-quick-picks",
            "home-listen-again", "home-artists", "home-albums", "home-modality-divider", "home-cinema-seat",
            "home-continue-watching", "home-cinema-spotlight", "home-videos", "home-recently-watched", "home-byw-",
            "home-shelf-", "home-discover-movies", "home-discover-series",
            "saved-pill", "genre:", "watch-editorial-hero", "watch-empty-recent-watches", "watch-empty-byw-",
            "watch-empty-shelf-", "watch-discover-loading", "watch-discover-movies", "watch-discover-series",
            "watch-grid-row-", "embedded-clips-head", "embedded-clip-", "watch-featured-hero", "keep-watching",
            "films-head", "clips-head", "watch-recent-watches-tail", "watch-byw-", "watch-shelf-",
            "watch-discover-movies-tail", "watch-discover-series-tail",
        )

        /** Keys of the items inside a shelf's row, by the shelf that holds them; that shelf's row checks them. */
        val INNER_KEYS = mapOf(
            "rec-" to "home-listen-again", "lib-alb-" to "home-albums", "disc-alb-" to "home-albums",
            "liked-alb-" to "home-albums-you-like",
            "listen-fav-" to "listen-followed-artists", "lrec-" to "listen-again", "lalb-" to "listen-albums-shelf",
            "ldisc-" to "listen-suggested-albums-shelf", "watch-clip-" to "clips-head",
        )

        const val EMBEDDED_WHY = "drawn only by WatchScreen(embedded = true); main called WatchScreen once, not embedded " +
            "(git grep 'WatchScreen(' on origin/main)"

        /** Enums behind chip groups and tabs on main, by name, so a value with no row fails. */
        val ENUMS = listOf(
            "Room" to "com.peartube.app.Room",
            "HomeScope" to "com.peartube.app.HomeScope",
            "ListenTab" to "com.peartube.app.ListenTab",
            "WatchFilter" to "com.peartube.app.WatchFilter",
            "LibrarySubTab" to "com.peartube.app.LibrarySubTab",
            "SearchScope" to "com.peartube.app.SearchScope",
            "SearchSource" to "com.peartube.app.SearchSource",
            "DiscoverTab" to "com.peartube.app.DiscoverTab",
            "TrackSort" to "com.peartube.app.TrackSort",
            "CinemaGridSort" to "com.peartube.app.ui.CinemaGridSort",
        )

        /** Values on origin/main that the four rooms removed from their enum; each still needs a row. */
        val REMOVED_VALUES = mapOf(
            "Room" to listOf("Home", "Listen", "Discover", "Library"),
            "HomeScope" to listOf("Liked"),
            "WatchFilter" to listOf("Creators"),
            "LibrarySubTab" to listOf("Music"),
        )

        const val BAR_WAIT_MS = 5_000L

        const val TRACKS_WHY = "the sort menu sits in the Tracks tab: on main Listen › Tracks (2 taps), now " +
            "Music › Library › Tracks, one deeper because Listen became Music's Library tab"
        const val SOURCES_WHY = "unchanged: the source toggles sit in Search › Sources, which a query opens; " +
            "on main also 3 (Find, a query, Sources)"
        const val DISCOVER_WHY = "DiscoverScreen, the only screen that draws DiscoverTab, has no caller on origin/main " +
            "(git grep 'DiscoverScreen(' finds only its declaration), so main showed no Everything or Videos tab"

        /** Neutral test input for the Quick Picks shelf; the relay holds no music. */
        val NEUTRAL_SONGS = MusicDiscoverData(
            mood = "featured", query = "",
            songs = listOf(SuggestedSong(id = "song-1", title = "Song 1", artist = "Artist 1", album = "Album 1", durationSecs = 180, artUrl = "", previewUrl = "")),
        )

        /** Neutral test input for Listen's Tracks tab and its sort menu; the relay holds no music. */
        val NEUTRAL_TRACK = Entry(
            key = "album-1", id = "album-1", title = "Artist 1 · Album 1", size = 1_000_000L, sha256 = "sha-track",
            local = true, streamUrl = "", sourceKind = "channel", season = 1, episode = 1,
            music = MusicMeta(title = "Track 1", artist = "Artist 1"),
        )

        /** Real catalog titles, ids and sizes, read over HTTP from the PearTube relay (GET /v1/entries). */
        val FIXTURE = """
{
  "entries": [
    {
      "id": { "value": "clip:8ca867855cbd76bd", "source": "GET /v1/entries: id of the clip titled below", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "title": { "value": "Lying From You - Linkin Park (Meteora)", "source": "GET /v1/entries: title", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "size": { "value": 4436906, "source": "GET /v1/entries: size in bytes", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" }
    },
    {
      "id": { "value": "imdb:tt0103064", "source": "GET /v1/entries: id of the movie titled below", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "title": { "value": "Terminator 2: Judgment Day", "source": "GET /v1/entries: title", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "size": { "value": 52909268332, "source": "GET /v1/entries: size in bytes", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" }
    },
    {
      "id": { "value": "imdb:tt0103359:s01e37", "source": "GET /v1/entries: id of the episode titled below", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "title": { "value": "Batman: The Animated Series", "source": "GET /v1/entries: title", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "size": { "value": 2691388547, "source": "GET /v1/entries: size in bytes", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "season": { "value": 1, "source": "GET /v1/entries: season", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" },
      "episode": { "value": 37, "source": "GET /v1/entries: episode", "measuredAt": "2026-12-19T01:39:07Z", "state": "settled" }
    }
  ]
}
        """.trimIndent()
    }
}
