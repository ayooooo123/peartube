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
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import com.peartube.app.AppModel
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogSearchState
import com.peartube.app.CreatorSuggestion
import com.peartube.app.DiscoverItem
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.MusicMeta
import com.peartube.app.Room
import com.peartube.app.SearchScope
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.Status
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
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
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import kotlin.concurrent.thread

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SearchRoomTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val model = AppModel(activity.application)
    private var host: PlayerHost? = null
    private val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)

    @Before fun offline() {
        ExternalDiscoveryApi.clearnetRequestHook = { url ->
            // A cancelled spelling lookup cancels the entire dispatch, unlike an offline response.
            if (url.startsWith("https://suggestqueries.google.com/")) throw java.io.IOException("offline")
            throw CancellationException("offline")
        }
        model.onboardingCompleted.value = true
        model.settings.value = model.settings.value.copy(privateRouting = true)
        model.discoverCreatorsLoaded.value = true
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @After fun dispose() {
        controller.pause().stop().destroy()
        host?.destroy()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private fun showSearch(from: Room, entries: List<Entry> = emptyList()) {
        activity.actionBar?.hide()
        model.entries.value = entries
        model.selectRoom(from)
        model.selectRoom(Room.Search)
        val player = PlayerHost(activity)
        host = player
        activity.setContent { App(model, player) }
        rule.waitForIdle()
    }

    private fun chip(label: String) = tab and hasText(label) and !hasContentDescription(label)

    private fun expectRoom(room: Room, scope: SearchScope, query: String) {
        rule.waitForIdle()
        assertEquals(Room.Search, model.currentRoom.value)
        assertEquals(scope, model.searchScope.value)
        assertEquals(query, model.query.value)
        rule.onNode(chip(room.label) and isSelected()).assertIsDisplayed()
        if (query.isNotEmpty()) rule.onNode(hasSetTextAction() and hasText(query)).assertIsDisplayed()
    }

    @Test fun enteringSearchUsesTheRoomJustLeftInsteadOfTheLastFilter() {
        for ((room, scope) in listOf(Room.Music to SearchScope.Music, Room.Watch to SearchScope.MoviesTv,
            Room.Creators to SearchScope.Creators)) {
            model.selectRoom(room)
            model.selectRoom(Room.Search)
            assertEquals("Search from $room", scope, model.searchScope.value)
        }
    }

    @Test fun explicitIntentsOverrideRoomButOrdinaryTermsKeepTheChosenScope() {
        model.selectRoom(Room.Watch)
        model.openMusicSearch()
        assertEquals(Room.Search, model.currentRoom.value)
        assertEquals(SearchScope.Music, model.searchScope.value)
        assertTrue(model.searchAutoFocus.value)
        model.searchScope.value = SearchScope.Library
        model.selectRoom(Room.Search)
        assertEquals(SearchScope.Library, model.searchScope.value)
        model.openSearchFor("Sample")
        assertEquals(SearchScope.Library, model.searchScope.value)
        assertEquals("Sample", model.query.value)
        model.openSearchFor("@channel")
        assertEquals(SearchScope.Creators, model.searchScope.value)
        assertEquals("@channel", model.query.value)
    }

    private fun replyCatalog(client: Socket, reply: JSONObject) {
        val input = client.getInputStream().buffered()
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val next = input.read()
            if (next < 0) return
            head.append(next.toChar())
        }
        val length = Regex("(?im)^content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
        repeat(length) { input.read() }
        val request = head.toString().substringBefore(" HTTP/")
        val catalog = request.startsWith("GET /v1/catalog/browse?")
        val body = (if (catalog) reply else JSONObject().put("error", "not in this test")).toString().toByteArray()
        val status = if (catalog) "200 OK" else "404 Not Found"
        val header = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\n" +
            "Connection: close\r\n\r\n"
        client.getOutputStream().apply {
            write(header.toByteArray() + body)
            flush()
        }
    }

    private fun withCatalogReply(reply: JSONObject, block: () -> Unit) {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serving = thread(isDaemon = true) {
            while (true) {
                val client = try { server.accept() } catch (_: SocketException) { break }
                thread(isDaemon = true) {
                    try { client.use { replyCatalog(it, reply) } } catch (_: IOException) {}
                }
            }
        }
        val apiUrl = "http://127.0.0.1:${server.localPort}"
        // The engine runs at this address already: skip the start-up loads that a new apiUrl runs.
        model.javaClass.getDeclaredField("lastLoadedApiUrl").apply { isAccessible = true }.set(model, apiUrl)
        model.status.value = Status.from(JSONObject().put("apiUrl", apiUrl))
        try {
            showSearch(Room.Watch)
            block()
        } finally {
            server.close()
            serving.join(3_000)
        }
    }

    private fun awaitCatalog(query: String) {
        rule.waitForIdle()
        model.query.value = query
        rule.waitForIdle()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            val state = model.catalogSearch.value
            state.query == query && !state.busy
        }
        rule.waitForIdle()
    }

    @Test fun watchSearchShowsWhyCatalogSearchFailed() {
        withCatalogReply(JSONObject().put("error", "Catalog answered 500")) {
            awaitCatalog("garden")
            rule.onNode(hasText("Catalog answered 500")).assertIsDisplayed()
        }
    }

    @Test fun watchSearchExplainsWhenClearnetMetadataIsBlocked() {
        withCatalogReply(JSONObject().put("note", "Clearnet metadata disabled")) {
            awaitCatalog("garden")
            rule.onNode(
                hasText("Movies and shows search is off while 2-Hop Private routing or P2P-only metadata is on."),
            ).assertIsDisplayed()
        }
    }

    @Test fun aNewCatalogQueryDropsOldMoviesAndShowsButARefreshKeepsThem() {
        val movie = CatalogBrowseItem("tt1", "film", title = "First film")
        val show = CatalogBrowseItem("tt2", "show", type = "series", title = "First show")
        val old = CatalogSearchState(query = "first", movies = listOf(movie), series = listOf(show))
        // Keep the main looper paused until the queued provider job has been cancelled.
        fun pending(query: String) = runBlocking(Dispatchers.Default) {
            model.catalogSearch.value = old
            model.searchExternalCatalog(query)
            model.catalogSearch.value.also { model.searchExternalCatalog("") }
        }
        assertEquals(old.copy(busy = true), pending("first"))
        assertEquals(CatalogSearchState(query = "second", busy = true), pending("second"))
    }

    @Test fun chipsAboveTheFieldKeepTheQueryAndBackReentersFromMusic() {
        showSearch(Room.Watch)
        expectRoom(Room.Watch, SearchScope.MoviesTv, "")
        val field = rule.onNode(hasSetTextAction())
        val top = field.fetchSemanticsNode().boundsInRoot.top
        for (room in listOf(Room.Music, Room.Watch, Room.Creators)) {
            val node = rule.onNode(chip(room.label))
            assertTrue("$room belongs above the field", node.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.bottom <= top)
        }
        field.performTextReplacement("Arc")
        rule.onNode(chip("Music")).performClick()
        expectRoom(Room.Music, SearchScope.Music, "Arc")
        rule.onNode(chip("Watch")).performClick()
        expectRoom(Room.Watch, SearchScope.MoviesTv, "Arc")
        rule.onNode(chip("Creators")).performClick()
        expectRoom(Room.Creators, SearchScope.Creators, "Arc")
        rule.onNode(hasContentDescription("Clear search")).performClick()
        expectRoom(Room.Creators, SearchScope.Creators, "")
        rule.runOnIdle { activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
        assertEquals(Room.Music, model.currentRoom.value)
        rule.onNode(tab and hasContentDescription("Search")).performClick()
        expectRoom(Room.Music, SearchScope.Music, "")
    }

    private fun entry(id: String, title: String, size: Long = 100L) =
        Entry(id, id, title, size, "", false, streamUrl = "", sourceKind = "channel")

    private fun result(text: String) {
        val list = hasScrollAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)
        rule.onAllNodes(list).onFirst().performScrollToNode(hasText(text))
        rule.onNode(hasText(text)).assertIsDisplayed()
    }

    @Test fun otherRoomMatchesLeadToTheLocalFilmClipAndTrackWithoutLeavingSearch() {
        showSearch(Room.Music, listOf(
            entry("song", "Artist A · Album A").copy(music = MusicMeta("Arc song", "Artist A")),
            entry("imdb:tt1", "Arc film"), entry("clip", "Arc video"),
        ))
        rule.onNode(hasSetTextAction()).performTextReplacement("Arc")
        fun open(room: Room, scope: SearchScope, title: String) {
            val label = "Open in ${room.label}"
            result(label)
            rule.onNode(hasText(label) and hasClickAction()).performClick()
            expectRoom(room, scope, "Arc")
            result(title)
        }
        open(Room.Watch, SearchScope.MoviesTv, "Arc film")
        open(Room.Creators, SearchScope.Creators, "Arc video")
        open(Room.Music, SearchScope.Music, "Arc song")
    }

    @Test fun savedAndRestingHitsClaimNoRunningCheck() {
        fun hits(key: String, word: String, local: Boolean) = listOf(
            entry("song-$key", "Artist A · Album $word").copy(music = MusicMeta("Arc song $word", "Artist A")),
            entry("imdb:tt$key", "Arc film $word"),
        ).map { it.copy(local = local, swarmState = "discovering") }
        // What an engine reports for a closed file: 'discovering', though no lookup runs.
        showSearch(Room.Music, hits("1", "one", local = true) + hits("2", "two", local = false))
        rule.onNode(hasSetTextAction()).performTextReplacement("Arc")
        fun count(label: String) = rule.onAllNodes(hasContentDescription(label, substring = true, ignoreCase = true),
            useUnmergedTree = true).fetchSemanticsNodes().size
        for ((scope, title) in listOf(SearchScope.Music to "Arc song", SearchScope.MoviesTv to "Arc film",
            SearchScope.Library to "Arc film")) {
            model.searchScope.value = scope
            rule.waitForIdle()
            result("$title one")
            assertTrue("$scope: the saved hit is here", count("On this phone.") > 0)
            assertEquals("$scope: a hit claims a running check", 0, count("checking"))
            result("$title two")
            assertEquals("$scope: a hit claims a running check", 0, count("checking"))
        }
    }

    @Test fun secondaryFiltersRemainReachableAndCanReturnToARoomWithTheSameQuery() {
        showSearch(Room.Music)
        rule.onNode(hasSetTextAction()).performTextReplacement("Arc")
        val strip = hasScrollAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.HorizontalScrollAxisRange)
        for (scope in listOf(SearchScope.Top, SearchScope.Videos, SearchScope.Lossless,
            SearchScope.Library, SearchScope.Sources, SearchScope.Relays)) {
            val action = hasText(scope.label) and hasClickAction()
            val filter = action and hasAnyAncestor(strip)
            if (rule.onAllNodes(filter).fetchSemanticsNodes().isEmpty()) {
                rule.onAllNodes(strip and SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex))
                    .onFirst().performScrollToNode(action)
            }
            rule.onNode(filter).performSemanticsAction(SemanticsActions.OnClick)
            rule.waitForIdle()
            assertEquals(scope, model.searchScope.value)
            assertEquals("Arc", model.query.value)
        }
        rule.onNode(chip("Watch")).performClick()
        expectRoom(Room.Watch, SearchScope.MoviesTv, "Arc")
    }

    // Neutral CI examples exercise the same artist handoff. Only the external, measured catalog produces PNGs.
    @Test fun captureSearchFrames() {
        val values = System.getenv("PEARTUBE_SEARCH_DATA_SOURCES")?.let { path ->
            val rows = JSONObject(File(path).readText()).getJSONArray("values")
            (0 until rows.length()).map { rows.getJSONObject(it) }.associateBy { it.getString("id") }
        }
        fun measured(id: String) = values?.getValue(id)?.also {
            assertEquals(id, "settled", it.getString("state"))
            assertTrue(id, it.getString("source").isNotBlank() && it.getString("measuredAt").isNotBlank())
        }
        fun text(id: String, neutral: String) = measured(id)?.getString("text") ?: neutral
        val artist = text("m-art", "Artist A")
        val song = text("m-song", "Song A")
        val album = text("m-alb", "Album A")
        // The snapshot records the audio byte count in its source note, not the title object.
        val bytes = measured("m-song")?.getString("source")?.let { source ->
            requireNotNull(Regex("([0-9,]+) B\\b").find(source)).groupValues[1].replace(",", "").toLong()
        } ?: 100L
        val film = text("w-d2", "Film A")
        val movie = measured("w-d2")?.getJSONObject("value")
        val creator = text("bar-c-av2", "Channel A")
        val source = measured("bar-c-av2")?.getJSONObject("value")?.getString("source") ?: "youtube"
        showSearch(Room.Music, listOf(
            entry("song", "$artist · $album", bytes).copy(music = MusicMeta(song, artist)),
            entry("imdb:tt1", film, movie?.getLong("bytes") ?: 100L).copy(year = movie?.getInt("year")?.toString()),
        ))
        fun frame(letter: Char) {
            rule.waitForIdle()
            if (values == null) return
            val window = activity.window.decorView
            val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
            rule.runOnIdle { window.draw(Canvas(image)) }
            File("build/search").apply { mkdirs() }.resolve("at-12$letter.png").outputStream().use {
                assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
            image.recycle()
        }
        // Select the same inputs on the old UI, which has no room chips. Assert the handoff after saving both states.
        if (model.error.value == "not in this test: start") model.error.value = null
        frame('a')
        model.searchScope.value = SearchScope.Music
        model.query.value = artist
        frame('b')
        rule.onNode(hasText("Search in Watch")).assertExists()
        model.searchScope.value = SearchScope.MoviesTv
        model.query.value = film
        frame('c')
        model.searchScope.value = SearchScope.Creators
        model.query.value = creator
        rule.waitForIdle()
        // Dispatch this query before supplying its offline provider response.
        rule.waitUntil { model.catalogSearch.value.query == creator }
        rule.waitForIdle()
        model.creatorSuggestions.value = listOf(CreatorSuggestion("channel", creator, "", "", "", "", source))
        @Suppress("UNCHECKED_CAST")
        val videos = model.field("_searchExternalVideos") as MutableStateFlow<List<DiscoverItem>>
        videos.value = listOf("bar-c-top-t", "bar-c-r2-t").mapIndexed { index, id ->
            DiscoverItem(id, source, title = text(id, "Video $index"), creatorName = creator)
        }
        frame('d')
        result(text("bar-c-top-t", "Video 0"))
        model.clearCreatorSuggestions()
        model.clearSearchExternalVideos()
        model.query.value = artist
        frame('e')
        rule.onNode(hasText("Open in Music")).assertIsDisplayed().performClick()
        expectRoom(Room.Music, SearchScope.Music, artist)
        result(song)
    }
}
