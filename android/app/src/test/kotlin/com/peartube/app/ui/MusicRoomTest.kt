package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.font.FontWeight
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.FavoriteArtistFileStore
import com.peartube.app.FavoriteArtistRecord
import com.peartube.app.FavoriteArtistReducer
import com.peartube.app.ListenTab
import com.peartube.app.MusicMeta
import com.peartube.app.player.PlayerHost
import com.peartube.app.SavedSongRecord
import com.peartube.app.SongCollectionFileStore
import com.peartube.app.SongCollectionReducer
import com.peartube.app.Screen
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.TrackMenuTarget
import com.peartube.app.YtmArtistPage
import com.peartube.app.YtmArtistSummary
import com.peartube.app.YtmSearchResult
import com.peartube.app.YtmSongItem
import com.peartube.app.fold
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlin.coroutines.ContinuationInterceptor
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Job
import kotlinx.coroutines.ThreadContextElement
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.CoroutineContext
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
import java.io.FileNotFoundException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The Music room of the redesign (frames 1–4): Library's On this phone view, the pear on album rows, the album
 * page's facts and heart, Home's Jump back in and Albums you like, and the artist page's follow and band videos.
 * All names are neutral test input.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class MusicRoomTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val models = mutableListOf<AppModel>()
    private lateinit var activity: ComponentActivity

    @After fun dispose() {
        models.forEach(::release)
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    // AppModel.onCleared only unregisters the receiver; release the worker as in LanTvDiscoveryModelTest.
    private fun release(model: AppModel) {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
    }

    private fun song(key: String, title: String, artist: String = "Artist A", album: String = "Album A", local: Boolean = true,
        source: String = "", seeders: Int = 0, swarmState: String = "discovering") = Entry(
        key = key, id = key, title = "$artist · $album", size = 1_000_000L, sha256 = "sha-$key", local = local, streamUrl = "",
        sourceKind = "channel", source = source, season = 1, episode = key.last().digitToInt(),
        music = MusicMeta(title = title, artist = artist), seeders = seeders, swarmState = swarmState,
    )

    private fun start(setUp: (AppModel) -> Unit): AppModel {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        setUp(model)
        val host = PlayerHost(activity)
        activity.setContent { App(model, host) }
        rule.waitForIdle()
        return model
    }

    // Waits for a background save without touching it (an AtomicFile read mid-write restores the backup).
    private fun awaitSave(file: File, done: (String) -> Boolean) {
        val backup = File(file.path + ".bak")
        fun committed(): Boolean {
            if (backup.exists()) return false
            // startWrite can rename the file to its backup just before we open it.
            val text = try { file.readText() } catch (_: FileNotFoundException) { return false }
            return !backup.exists() && done(text)
        }
        val deadline = System.currentTimeMillis() + 5_000
        while (!committed()) {
            assertTrue("Timed out waiting for ${file.name} to be saved", System.currentTimeMillis() < deadline)
            Thread.sleep(50)
        }
        Thread.sleep(200) // a late racing save would land here
    }

    private fun exists(matcher: SemanticsMatcher) = rule.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()
    private fun press(matcher: SemanticsMatcher) {
        rule.onAllNodes(matcher).onFirst().performClick()
        rule.waitForIdle()
    }

    @Test fun captureMusicFrames() {
        val model = start {
            it.entries.value = listOf(song("a-1", "Song 1", local = false))
            it.recentSongs.value = listOf(SavedSongRecord(id = "r-1", title = "Song 1", artist = "Artist A", entryKey = "a-1"))
        }
        fun capture(frame: Int) {
            rule.waitForIdle()
            val window = activity.window.decorView
            val image = android.graphics.Bitmap.createBitmap(window.width, window.height, android.graphics.Bitmap.Config.ARGB_8888)
            rule.runOnIdle { window.draw(android.graphics.Canvas(image)) }
            File("build/music").apply { mkdirs() }.resolve("at-$frame.png").outputStream().use {
                image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
            }
            image.recycle()
        }
        capture(1)
        model.openMusicLibrary(ListenTab.Albums)
        capture(2)
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        capture(3)
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        capture(4)
        assertTrue("an unmeasured song stays Checking", exists(hasContentDescription("Still checking who has a copy.")))
    }

    @Test fun onlyAnExplicitLibraryDestinationLeavesOnThisPhone() {
        val model = start { it.entries.value = listOf(song("a-1", "Song 1")) }
        model.listenSavedOnly.value = true
        model.openMusicLibrary()
        assertTrue("plain Library keeps the saved view", model.listenSavedOnly.value)
        model.openMusicLibrary(ListenTab.Artists)
        assertFalse("an explicit Artists link leaves the saved view", model.listenSavedOnly.value)
        rule.waitForIdle()
        assertTrue("the link shows the artist", exists(hasText("Artist A")))
    }

    @Test fun everyPhoneStateSurfaceAgreesOnWhatIsOnThisPhone() {
        fun state(key: String, title: String, album: String, local: Boolean, cached: Long) =
            song(key, title, album = album, local = local).copy(cachedBytes = cached)
        val model = start {
            it.entries.value = listOf(
                state("a-1", "Saved Song", "Album A", local = true, cached = 1_000_000L).copy(id = "yt:a:s01e01"),
                state("b-1", "Cached Song", "Album B", local = false, cached = 1_000_000L),
                state("c-1", "Partial Song", "Album C", local = false, cached = 500_000L),
                state("d-1", "Remote Song", "Album D", local = false, cached = 0L),
            )
            it.openMusicLibrary(ListenTab.Albums)
        }
        val here = hasContentDescription("On this phone. Still checking who else has a copy.")
        fun count(m: SemanticsMatcher) = rule.onAllNodes(m, useUnmergedTree = true).fetchSemanticsNodes().size
        assertEquals("the saved YouTube album is here", 1, count(here))
        assertEquals("the three others are still checking", 3, count(hasContentDescription("Still checking who has a copy.")))
        assertFalse("an album row shows one state, the pear", exists(hasText("saved", substring = true)))

        press(hasText("Album A"))
        assertEquals("the album pill and its saved song row both say here", 2, count(here))
        model.popScreen()
        model.openMusicLibrary(ListenTab.Tracks)
        rule.waitForIdle()
        assertEquals("only the saved song is here", 1, count(here))
        assertEquals("the unsaved songs stream", 3, count(hasText("Streams over swarm", substring = true)))

        press(hasText("On this phone"))
        assertTrue("On this phone counts the one saved song", exists(hasText("1 song on this phone", substring = true)))
        assertTrue("it lists the saved song", exists(hasText("Saved Song", substring = true)))
        assertFalse("a cached song is not on this phone", exists(hasText("Cached Song", substring = true)))
    }

    @Test fun duplicateFilesAreVersionsNotSwarmCopies() {
        val model = start {
            val first = song("a-1", "Song", seeders = 4, swarmState = "settled")
            it.entries.value = listOf(first, first.copy(key = "b-1", id = "b-1", sha256 = "second"))
        }
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()
        assertTrue("two library versions", exists(hasText("2 versions", substring = true)))
        assertTrue("saved here, four other copies", exists(hasContentDescription("On this phone. 4 other copies seen.")))
    }

    private fun followLibrary(model: AppModel, key: String = fold("Artist A")) {
        model.pushScreen(Screen.ArtistDetail(key))
        rule.waitForIdle()
        press(hasText("Follow"))
    }

    @Test fun everyFollowedArtistsListOpensTheLibraryArtist() {
        val model = start { it.entries.value = listOf(song("a-1", "Song")) }
        followLibrary(model)
        model.popScreen()
        model.openMusicLibrary(ListenTab.Artists)
        rule.waitForIdle()
        assertTrue("followed artists shelf", exists(hasText("Followed Artists")))
        press(hasText("Artist A"))
        assertEquals("from Music", Screen.ArtistDetail(fold("Artist A")), model.screen.value)

        model.popScreen()
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        assertTrue("Liked Songs lists followed artists", exists(hasText("Followed Artists")))
        press(hasText("Artist A"))
        assertEquals("from Liked Songs", Screen.ArtistDetail(fold("Artist A")), model.screen.value)
    }

    @Test fun libraryAndSameNameExternalSheetFollowsStayIndependent() {
        val model = start { it.entries.value = listOf(song("a-1", "Song")) }
        // Load the linked Material sheet strings without packaging the native worklet assets.
        val resources = File("build/intermediates/linked_resources_binary_format/debug/processDebugResources")
            .listFiles()!!.single { it.extension == "ap_" }
        activity.assets.javaClass.getMethod("addAssetPath", String::class.java).invoke(activity.assets, resources.absolutePath)
        followLibrary(model)
        fun sheet(id: String) {
            model.openTrackMenu(TrackMenuTarget(
                title = "Other Song", artist = "Artist A", artistBrowseId = id,
                album = "External Album", albumBrowseId = "album-x", isExternal = true,
            ))
            rule.waitForIdle()
        }
        fun ids() = model.favoriteArtists.value.map { it.browseId }.sorted()
        sheet("artist-x")
        assertTrue("a library follow does not mark the external sheet Following", exists(hasText("Follow Artist A")))
        press(hasText("Follow Artist A"))
        sheet("artist-y")
        press(hasText("Follow Artist A"))
        assertEquals(listOf("", "artist-x", "artist-y"), ids())
        model.updateFavoriteArtistDiscography("artist-x", "Artist A", listOf(YtmSongItem("externalso1", "Other Song", "Artist A")))
        val file = File(activity.filesDir, "favorite-artists.json")
        awaitSave(file) { text -> FavoriteArtistReducer.decode(text).any { it.browseId == "artist-x" && it.songs.isNotEmpty() } }
        model.favoriteArtists.value = FavoriteArtistFileStore(file).load()
        assertEquals(listOf("", "artist-x", "artist-y"), ids())
        assertEquals(mapOf("" to listOf("Song"), "artist-x" to listOf("Other Song"), "artist-y" to emptyList()),
            model.favoriteArtists.value.associate { it.browseId to it.songs.map { song -> song.title } })
        sheet("artist-x")
        press(hasText("Following Artist A"))
        assertEquals(listOf("", "artist-y"), ids())
        press(hasText("Following"))
        assertEquals(listOf("artist-y"), ids())
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        press(hasText("Artist A"))
        assertEquals(Screen.ExternalArtistDetail("artist-y", "Artist A", ""), model.screen.value)
    }

    @Test fun recoveredArtistPageUnfollowsTheStoredFallbackOnly() {
        val name = "Fixture Artist"
        val fallback = "itunes:artist:$name"
        val recovered = "UCRecovered"
        val other = "UCOther"
        val model = start {
            it.favoriteArtists.value = listOf(FavoriteArtistRecord(browseId = other, name = name))
        }
        // Exercise the real resolver with cached results for offline fallback and recovery.
        @Suppress("UNCHECKED_CAST")
        fun <T> cache(field: String) = ExternalDiscoveryApi::class.java.getDeclaredField(field)
            .apply { isAccessible = true }.get(ExternalDiscoveryApi) as MutableMap<String, Pair<Long, T>>
        val searches = cache<YtmSearchResult>("ytmSearchCache")
        val pages = cache<YtmArtistPage>("ytmArtistCache")
        val query = "ytm:${name.lowercase()}"
        val now = System.currentTimeMillis()
        val previousSearch = searches.put(query, now to YtmSearchResult(name))
        val previousFallback = pages.put(fallback, now to YtmArtistPage(fallback, name, "Fallback page"))
        val previousPage = pages.put(recovered, now to YtmArtistPage(recovered, name, "Recovered page"))
        try {
            model.openExternalArtist(fallback, name)
            rule.waitUntil(5_000) { exists(hasText("Fallback page")) }
            press(hasContentDescription("Follow artist"))
            val file = File(activity.filesDir, "favorite-artists.json")
            awaitSave(file) { FavoriteArtistReducer.decode(it).size == 2 }
            val store = FavoriteArtistFileStore(file)
            model.popScreen()
            model.favoriteArtists.value = store.load()
            assertEquals(listOf(fallback, other), model.favoriteArtists.value.map { it.browseId })
            searches[query] = now to YtmSearchResult(name, artists = listOf(YtmArtistSummary(recovered, name)))
            model.pushScreen(Screen.LikedSongs)
            rule.waitForIdle()
            press(hasText(name))
            rule.waitUntil(5_000) { exists(hasText("Recovered page")) }
            assertTrue("the recovered page still offers Unfollow for the stored fallback",
                exists(hasContentDescription("Unfollow artist")))
            press(hasContentDescription("Unfollow artist"))
            assertEquals(listOf(other), model.favoriteArtists.value.map { it.browseId })
            awaitSave(file) { FavoriteArtistReducer.decode(it).singleOrNull()?.browseId == other }
            assertEquals("only the independent namesake survives", listOf(other), store.load().map { it.browseId })
        } finally {
            if (previousSearch == null) searches.remove(query) else searches[query] = previousSearch
            if (previousFallback == null) pages.remove(fallback) else pages[fallback] = previousFallback
            if (previousPage == null) pages.remove(recovered) else pages[recovered] = previousPage
        }
    }

    @Test fun libraryFollowCanBeRemovedAfterItsLastSongDisappears() {
        val model = start {
            it.entries.value = listOf(song("a-1", "Song"))
            it.favoriteArtists.value = listOf(FavoriteArtistRecord(browseId = "artist-x", name = "Artist A"))
        }
        followLibrary(model)
        model.popScreen()
        model.entries.value = emptyList()
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        press(hasText("Artist A"))
        assertTrue("the stored library follow still offers Unfollow", exists(hasText("Unfollow")))
        press(hasText("Unfollow"))
        assertEquals(listOf("artist-x"), model.favoriteArtists.value.map { it.browseId })
        val file = File(activity.filesDir, "favorite-artists.json")
        awaitSave(file) { FavoriteArtistReducer.decode(it).singleOrNull()?.browseId == "artist-x" }
        assertEquals("only the external follow survives restart", listOf("artist-x"),
            FavoriteArtistFileStore(file).load().map { it.browseId })
    }

    @Test fun independentlyLikedCopiesMergeIntoOnePlayingRowAndQueueEntry() {
        val a = song("a-1", "First Song", artist = "", local = false)
        val b = song("b-1", "First Song", artist = "")
        val other = song("c-2", "Second Song", artist = "")
        val model = start { it.entries.value = listOf(a, other) }
        model.catalog.value.allTracks.forEach { model.toggleLikeTrackRow(it) }
        model.entries.value = listOf(b)
        rule.waitForIdle()
        model.toggleLikeTrackRow(model.catalog.value.allTracks.single())
        val file = File(activity.filesDir, "liked-songs.json")
        awaitSave(file) { SongCollectionReducer.decode(it).size == 3 }
        val store = SongCollectionFileStore(file)
        model.likedSongs.value = store.load()
        assertEquals("both copies were liked independently", 3, model.likedSongs.value.size)
        model.entries.value = listOf(a, b, other)
        model.favoriteArtists.value = listOf(FavoriteArtistRecord(name = "Artist Q", songs = model.likedSongs.value))
        model.pushScreen(Screen.LikedSongs)
        val firstRow = hasText("First Song") and hasAnyAncestor(hasScrollAction())
        for (include in listOf(false, true)) {
            model.setIncludeFollowedArtistsInLiked(include)
            rule.waitForIdle()
            press(firstRow)
            val markers = rule.onAllNodes(hasContentDescription("Now playing")).fetchSemanticsNodes().size
            val queue = model.musicState.value.queue.map { it.key }.sorted()
            assertEquals("one marker and one queue entry per song (include=$include)",
                1 to listOf("b-1", "c-2"), markers to queue)
            assertEquals(1, rule.onAllNodes(firstRow).fetchSemanticsNodes().size)
        }
        model.setIncludeFollowedArtistsInLiked(false)
        rule.waitForIdle()
        press(hasContentDescription("Remove from Liked Songs") and hasAnyAncestor(hasScrollAction()))
        awaitSave(file) { SongCollectionReducer.decode(it).size == 1 }
        assertEquals("unlike removes both copies but keeps the other song after restart",
            listOf("c-2"), store.load().map { it.entryKey })
    }

    @Test fun likedAlternateAloneShowsPlayingWhenItsSavedCopyWins() {
        val original = song("a-1", "First Song", artist = "", local = false)
        val other = song("a-2", "Second Song", artist = "")
        val model = start { it.entries.value = listOf(original, other) }
        model.catalog.value.allTracks.forEach { model.toggleLikeTrackRow(it) }
        model.entries.value = listOf(original, other, song("b-1", "First Song", artist = ""))
        rule.waitForIdle()
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        press(hasText("First Song"))
        assertEquals("b-1", model.musicState.value.currentTrack?.key)
        fun weight(title: String): FontWeight? {
            val result = mutableListOf<TextLayoutResult>()
            rule.onAllNodes(hasText(title), useUnmergedTree = true).onFirst()
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(result) }
            return result.single().layoutInput.style.fontWeight
        }
        assertEquals("only the original liked row is playing", listOf(FontWeight.SemiBold, FontWeight.Medium),
            listOf(weight("First Song"), weight("Second Song")))
        assertEquals(1, rule.onAllNodes(hasContentDescription("Now playing")).fetchSemanticsNodes().size)
    }
    @Test fun aFollowedArtistWithoutLibrarySongsKeepsTheYouTubeMusicRoute() {
        // A Quick Pick follow can carry a name and no browse id; the library has no songs by it.
        val model = start {
            it.entries.value = listOf(song("a-1", "Song"))
            it.favoriteArtists.value = listOf(FavoriteArtistRecord(name = "Artist Q"))
            it.openMusicLibrary(ListenTab.Artists)
        }
        press(hasText("Artist Q"))
        assertEquals(Screen.ExternalArtistDetail(browseId = "", name = "Artist Q", artUrl = ""), model.screen.value)
    }

    @Test fun aFollowedYouTubeMusicArtistStillOpensItsOwnPage() {
        val model = start {
            it.entries.value = listOf(song("a-1", "Song"))
            it.favoriteArtists.value = listOf(FavoriteArtistRecord(browseId = "artist-r", name = "Artist R"))
            it.openMusicLibrary(ListenTab.Artists)
        }
        press(hasText("Artist R"))
        assertEquals(Screen.ExternalArtistDetail(browseId = "artist-r", name = "Artist R", artUrl = ""), model.screen.value)
    }

    @Test fun followingALibraryArtistAddsItsLibrarySongsToLikedSongs() {
        val model = start {
            it.entries.value = listOf(song("a-1", "First Song"), song("a-2", "Second Song"))
            it.setIncludeFollowedArtistsInLiked(true)
        }
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        press(hasText("Follow"))
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        assertTrue("the first library song is in Liked Songs", exists(hasText("First Song")))
        assertTrue("the second library song is in Liked Songs", exists(hasText("Second Song")))
    }

    @Test fun likingAnAlbumKeepsEveryLikeAfterARestart() {
        val keys = (1..9).map { "a-$it" }
        val model = start { model -> model.entries.value = keys.map { song(it, "Song $it") } }
        val file = File(activity.filesDir, "liked-songs.json")
        fun reloaded(expected: Int): Int {
            awaitSave(file) { SongCollectionReducer.decode(it).size == expected }
            return SongCollectionFileStore(file).load().size
        }
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()
        press(hasContentDescription("Like album"))
        assertEquals("every song is liked", 9, model.likedSongs.value.size)
        assertEquals("all nine likes survive a restart", 9, reloaded(9))

        press(hasContentDescription("Unlike album"))
        assertEquals("no like survives an album unlike", 0, reloaded(0))
    }

    @Test fun rapidAlbumLikeAndSingleUnlikePersistInTapOrder() {
        val model = start { it.entries.value = listOf(song("a-1", "Song")) }
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()

        delayFirstSave(model, firstTap = {
            rule.onAllNodes(hasContentDescription("Like album")).onFirst().performClick()
        }, secondTap = {
            model.toggleLikeTrackRow(model.catalog.value.allTracks.single())
            assertTrue("the last tap removed the like", model.likedSongs.value.isEmpty())
        })
        val file = File(activity.filesDir, "liked-songs.json")
        assertTrue("the unlike reached disk", file.exists())
        assertEquals("the last tap survives restart", emptyList<SavedSongRecord>(), SongCollectionFileStore(file).load())
    }

    @Test fun rapidFollowAndUnfollowPersistInTapOrder() {
        val model = start { it.entries.value = listOf(song("a-1", "Song")) }
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        delayFirstSave(model, { press(hasText("Follow")) }, { press(hasText("Following")) })
        assertTrue("unfollowed in memory", model.favoriteArtists.value.isEmpty())
        val file = File(activity.filesDir, "favorite-artists.json")
        assertTrue("the unfollow reached disk", file.exists())
        assertTrue("unfollow survives restart", FavoriteArtistFileStore(file).load().isEmpty())
    }

    private fun AppModel.receiveExternalFollow(id: String, name: String, channel: String = "aaaa") {
        val select = javaClass.declaredMethods.singleOrNull { it.name == "selectLibrary" }
        assertTrue("account library selection is supported", select != null)
        select!!.apply { isAccessible = true }.invoke(this, channel, false)
        javaClass.getDeclaredMethod("buildAccountLocalSnapshot").apply { isAccessible = true }.invoke(this)
        val artist = JSONObject().put("name", name).put("browseId", id).put("followedAt", 123L)
        val plan = com.peartube.app.AccountMergePlan.from(
            JSONObject().put("followedArtists", JSONObject().put("put", org.json.JSONArray().put(artist))),
        )
        javaClass.getDeclaredMethod("applyRemoteLibraryPlans", plan.javaClass)
            .apply { isAccessible = true }.invoke(this, plan)
    }

    @Test fun artworkBeforeRemoteUnfollowCannotRepublishTheFollow() = checkArtworkRace(removeFirst = false)

    @Test fun artworkAfterRemoteUnfollowCannotRestoreTheArtist() = checkArtworkRace(removeFirst = true)

    private fun checkArtworkRace(removeFirst: Boolean) {
        val model = start {}
        val id = "UCArtworkRace"
        val name = "Artwork Race"
        @Suppress("UNCHECKED_CAST")
        val pages = ExternalDiscoveryApi::class.java.getDeclaredField("ytmArtistCache")
            .apply { isAccessible = true }.get(ExternalDiscoveryApi) as MutableMap<String, Pair<Long, YtmArtistPage>>
        val song = YtmSongItem(videoId = "externalso1", title = "Received Track", artist = name)
        val page = YtmArtistPage(id, name, artUrl = "https://example.org/cover.jpg", topSongs = listOf(song))
        val previous = pages.put(id, System.currentTimeMillis() to page)
        val scope = AppModel::class.java.getDeclaredField("scope").apply { isAccessible = true }
        val original = scope.get(model) as CoroutineScope
        val release = CountDownLatch(1)
        val gate = object : ThreadContextElement<Unit> {
            override val key = object : CoroutineContext.Key<ThreadContextElement<Unit>> {}
            override fun updateThreadContext(context: CoroutineContext) {
                // Hold even a cache hit before the lookup can return to Main.
                if (context[ContinuationInterceptor] === Dispatchers.IO) release.await(10, TimeUnit.SECONDS)
            }
            override fun restoreThreadContext(context: CoroutineContext, oldState: Unit) = Unit
        }
        try {
            scope.set(model, CoroutineScope(original.coroutineContext + gate))
            model.receiveExternalFollow(id, name)
            scope.set(model, original)
            fun field(key: String) = model.javaClass.getDeclaredField(key).apply { isAccessible = true }.get(model)
            val hydration = field("artistHydration") as Job
            assertTrue(hydration.isActive)
            val snapshot = model.javaClass.getDeclaredMethod("buildAccountLocalSnapshot")
                .apply { isAccessible = true }.invoke(model) as JSONObject
            val artistId = snapshot.getJSONArray("followedArtists").getJSONObject(0).getString("id")
            val removal = com.peartube.app.AccountMergePlan.from(
                JSONObject().put("followedArtists", JSONObject().put("remove", org.json.JSONArray().put(artistId))),
            )
            fun remove() {
                model.javaClass.getDeclaredMethod("applyRemoteLibraryPlans", removal.javaClass)
                    .apply { isAccessible = true }.invoke(model, removal)
            }
            if (removeFirst) remove()
            release.countDown()
            rule.waitUntil(5_000) {
                org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
                hydration.isCompleted
            }
            if (!removeFirst) {
                assertEquals(page.artUrl, model.favoriteArtists.value.single().artUrl)
                remove()
            }
            assertEquals("hydration never submits an account edit", emptySet<String>(), field("libraryMergeEdits"))
            assertTrue("remote unfollow survives the artwork response", model.favoriteArtists.value.isEmpty())
            val queue = field("libraryWrites")!!
            assertEquals(emptySet<String>(), queue.javaClass.getMethod("pendingKeys").invoke(queue))
        } finally {
            scope.set(model, original)
            release.countDown()
            if (previous == null) pages.remove(id) else pages[id] = previous
        }
    }

    @Test fun syncedExternalFollowFillsRowsAndShuffleWithoutOpeningArtist() {
        val model = start { it.entries.value = listOf(song("a-1", "Unrelated")) }
        val id = "UCSyncedArtist"
        val name = "Synced Artist"
        @Suppress("UNCHECKED_CAST")
        val pages = ExternalDiscoveryApi::class.java.getDeclaredField("ytmArtistCache")
            .apply { isAccessible = true }.get(ExternalDiscoveryApi) as MutableMap<String, Pair<Long, YtmArtistPage>>
        val track = YtmSongItem(videoId = "externalso1", title = "Received Track", artist = name)
        val previous = pages.put(id, System.currentTimeMillis() to YtmArtistPage(id, name, topSongs = listOf(track)))
        try {
            model.setIncludeFollowedArtistsInLiked(true)
            model.receiveExternalFollow(id, name)
            model.pushScreen(Screen.LikedSongs)
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            rule.waitUntil(7_000) { model.favoriteArtists.value.single().songs.isNotEmpty() || System.nanoTime() > deadline }
            rule.waitForIdle()
            val rows = rule.onAllNodes(hasText(track.title)).fetchSemanticsNodes().size
            model.shuffleLikedMusic()
            assertEquals(1 to listOf(track.title), rows to model.musicState.value.queue.map { it.title })
        } finally {
            if (previous == null) pages.remove(id) else pages[id] = previous
        }
    }

    @Test fun privateFollowDoesNotFetchAndChannelReplacementCancelsHydration() {
        val model = start { it.settings.value = it.settings.value.copy(privateRouting = true) }
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        ExternalDiscoveryApi.clearnetRequestHook = {
            started.countDown()
            release.await(5, TimeUnit.SECONDS)
            throw CancellationException("network disabled in test")
        }
        try {
            model.receiveExternalFollow("UCPrivateFollow", "Private Follow")
            assertFalse(started.await(300, TimeUnit.MILLISECONDS))
            model.settings.value = model.settings.value.copy(privateRouting = false)
            model.receiveExternalFollow("UCHeldFollow", "Held Follow")
            assertTrue("external hydration started", started.await(5, TimeUnit.SECONDS))
            val job = model.javaClass.getDeclaredField("artistHydration").apply { isAccessible = true }.get(model) as Job
            model.javaClass.getDeclaredMethod("selectLibrary", String::class.java, Boolean::class.javaPrimitiveType)
                .apply { isAccessible = true }.invoke(model, "bbbb", false)
            assertTrue(job.isCancelled)
            release.countDown()
            rule.waitForIdle()
            assertTrue(model.favoriteArtists.value.isEmpty())
        } finally {
            release.countDown()
        }
    }

    @Test fun syncedLibraryFollowUsesReceivingCatalogForRowsAndShuffle() {
        val model = start {
            it.entries.value = listOf(
                song("a-1", "First Song"), song("a-2", "Second Song"),
                song("b-1", "Unrelated Song", "Artist B", "Album B"),
            )
        }
        // CI overlays this test on the pre-sync app, which lacks the account decoder.
        val decode = FavoriteArtistRecord.Companion.javaClass.methods.singleOrNull { it.name == "fromAccountJson" }
        assertTrue("the account can receive artist follows", decode != null)
        fun received(id: String, browseId: String = "") = decode!!.invoke(
            FavoriteArtistRecord.Companion,
            JSONObject().put("id", id).put("name", "Artist A").put("browseId", browseId),
        ) as FavoriteArtistRecord
        val local = received("library:artist a")
        val external = received("external:6974756e65733a313233", "itunes:123")
        model.favoriteArtists.value = listOf(local, external)
        model.setIncludeFollowedArtistsInLiked(true)
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        val rows = listOf("First Song", "Second Song", "Unrelated Song").map { rule.onAllNodes(hasText(it)).fetchSemanticsNodes().size }
        model.shuffleLikedMusic()
        assertEquals(listOf(1, 1, 0) to listOf("a-1", "a-2"), rows to model.musicState.value.queue.map { it.key }.sorted())
        model.toggleFavoriteArtist(local.source, "", local.name)
        rule.waitForIdle()
        assertEquals("itunes:123", model.favoriteArtists.value.single().browseId)
        // The player still shows a queued song; check the playlist itself.
        assertTrue(exists(hasText("No liked songs yet")))
    }

    @Test fun followedAlternateAndLikedWinnerAppearOnceInRowsAndQueue() {
        val original = song("a-1", "First Song", artist = "", local = false)
        val other = song("a-2", "Second Song", artist = "")
        val model = start { it.entries.value = listOf(original, other) }
        followLibrary(model, "unknown")
        model.entries.value = listOf(original, other, song("b-1", "First Song", artist = ""))
        rule.waitForIdle()
        model.toggleLikeTrackRow(model.catalog.value.allTracks.single { it.entry.key == "b-1" })
        model.setIncludeFollowedArtistsInLiked(true)
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        val rows = listOf("First Song", "Second Song").map { rule.onAllNodes(hasText(it)).fetchSemanticsNodes().size }
        model.shuffleLikedMusic()
        val queue = model.musicState.value.queue.map { it.key }.sorted()
        assertEquals("one row and queue entry per song", listOf(1, 1) to listOf("a-2", "b-1"), rows to queue)
    }

    // Hold the first tap's IO before AtomicFile; independent writers can finish the second tap first.
    private fun delayFirstSave(model: AppModel, firstTap: () -> Unit, secondTap: () -> Unit) {
        val gate = CountDownLatch(1)
        val delayed = object : ThreadContextElement<Unit> {
            override val key = object : CoroutineContext.Key<ThreadContextElement<Unit>> {}
            override fun updateThreadContext(context: CoroutineContext) {
                check(gate.await(10, TimeUnit.SECONDS))
            }
            override fun restoreThreadContext(context: CoroutineContext, oldState: Unit) = Unit
        }
        val scope = AppModel::class.java.getDeclaredField("scope").apply { isAccessible = true }
        val original = scope.get(model) as CoroutineScope
        val first = Job()
        val second = Job()
        try {
            scope.set(model, CoroutineScope(first + delayed))
            firstTap()
            scope.set(model, CoroutineScope(second))
            secondTap()
            runBlocking {
                withTimeoutOrNull(1_000) { second.children.toList().joinAll() }
                gate.countDown()
                withTimeout(5_000) { (first.children + second.children).toList().joinAll() }
            }
        } finally {
            scope.set(model, original)
            gate.countDown()
            first.cancel()
            second.cancel()
        }
    }

    @Test fun anUntaggedLikeFollowsTheWinningCopyAndUnlikesOnce() {
        val original = song("a-1", "Song", artist = "", local = false)
        val model = start { it.entries.value = listOf(original) }
        model.toggleLikeTrackRow(model.catalog.value.allTracks.single())
        model.entries.value = listOf(original, song("b-1", "Song", artist = ""))
        rule.waitForIdle()
        assertEquals("b-1", model.catalog.value.allTracks.single().entry.key)
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()
        assertTrue("the winning copy keeps the album heart", exists(hasContentDescription("Unlike album")))
        press(hasContentDescription("Unlike album"))
        assertTrue("the old copy is unliked", model.likedSongs.value.isEmpty())
        press(hasContentDescription("Like album"))
        assertEquals(listOf("key:b-1"), model.likedSongs.value.map { it.id })
    }

    @Test fun followingUnknownArtistOpensItsLibraryPage() {
        // Untagged songs group under the catalog key "unknown" and read "Unknown artist".
        val model = start { it.entries.value = listOf(song("a-1", "Song", artist = "")) }
        model.pushScreen(Screen.ArtistDetail("unknown"))
        rule.waitForIdle()
        press(hasText("Follow"))
        assertEquals("its library song is followed", 1, model.favoriteArtists.value.single().songs.size)
        model.pushScreen(Screen.LikedSongs)
        rule.waitForIdle()
        press(hasText("Unknown artist"))
        assertEquals(Screen.ArtistDetail("unknown"), model.screen.value)
    }

    @Test fun aFollowedLibraryArtistKeepsEverySongAfterARestart() {
        val model = start { model -> model.entries.value = (1..301).map { song("a-$it", "Song $it").copy(episode = it) } }
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        press(hasText("Follow"))
        assertEquals("every library song is followed", 301, model.favoriteArtists.value.single().songs.size)
        val file = File(activity.filesDir, "favorite-artists.json")
        awaitSave(file) { FavoriteArtistReducer.decode(it).isNotEmpty() }
        assertEquals("every library song survives a restart", 301, FavoriteArtistFileStore(file).load().single().songs.size)
    }

    @Test fun anUnknownArtistAlbumLinkOpensItsLibraryPage() {
        val model = start { it.entries.value = listOf(song("a-1", "Song", artist = "Unknown artist")) }
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()
        press(hasText("Unknown artist") and hasClickAction())
        assertEquals(Screen.ArtistDetail("unknown"), model.screen.value)
        assertFalse("the page finds the artist", exists(hasText("Artist not found.")))
    }

    @Test fun aLibraryFollowKeepsItsSongsWhenTheSameNameExternalPageOpens() {
        val model = start { it.entries.value = listOf(song("a-1", "First Song"), song("a-2", "Second Song")) }
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        press(hasText("Follow"))
        val library = listOf("First Song", "Second Song")
        fun titles(record: FavoriteArtistRecord) = record.songs.map { it.title }.sorted()
        // What the external Artist A page reports once its discography loads.
        model.updateFavoriteArtistDiscography(
            browseId = "artist-x",
            name = "Artist A",
            songs = (1..3).map { YtmSongItem(videoId = "externalso$it", title = "External $it", artist = "Artist A") },
        )
        assertEquals("the library songs stay", library, titles(model.favoriteArtists.value.single()))

        val file = File(activity.filesDir, "favorite-artists.json")
        awaitSave(file) { text -> FavoriteArtistReducer.decode(text).singleOrNull()?.let(::titles) == library }
        val reloaded = FavoriteArtistFileStore(file).load()
        assertEquals("the library songs survive a restart", library, titles(reloaded.single()))
        val external = listOf(SavedSongRecord(id = "externalso1", title = "External 1", artist = "Artist A"))
        val revisited = FavoriteArtistReducer.updateArtistMetadata(reloaded, "artist-x", "Artist A", external)
        assertEquals("and stay after a restart", library, titles(revisited.single()))

        // A follow saved before sources existed keeps main's YouTube Music refresh.
        val legacy = listOf(FavoriteArtistRecord.fromJson(JSONObject().put("name", "Artist Q"))!!)
        assertEquals(listOf("External 1"), titles(FavoriteArtistReducer.updateArtistMetadata(legacy, "", "Artist Q", external).single()))
    }

    @Test fun followingALibraryArtistDoesNotSearchYouTubeMusicByName() {
        val model = start { it.entries.value = listOf(song("a-1", "Song")) }
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        val asked = CountDownLatch(1)
        ExternalDiscoveryApi.clearnetRequestHook = {
            asked.countDown()
            throw CancellationException("network disabled in test")
        }
        press(hasText("Follow"))
        assertFalse("no YouTube Music backfill by name", asked.await(3, TimeUnit.SECONDS))
    }

    @Test fun filteredPhoneCountDescribesMatchesNotTheWholePhone() {
        start {
            it.entries.value = listOf(song("a-1", "First"), song("a-2", "Second"))
            it.openMusicLibrary(ListenTab.Tracks)
            it.listenSavedOnly.value = true
            it.listenTrackFilter.value = "First"
        }
        assertTrue("one matching saved song", exists(hasText("1 matching", substring = true)))
    }

    @Test fun onThisPhoneListsOnlyTheSongsOnThePhone() {
        val model = start {
            it.entries.value = listOf(song("a-1", "Song 1"), song("a-2", "Song 2", local = false))
            it.openMusicLibrary(ListenTab.Albums)
        }
        rule.waitForIdle()
        assertTrue("Music › Library has an On this phone chip", exists(hasText("On this phone")))
        press(hasText("On this phone"))
        assertTrue("On this phone is the library's saved view", model.listenSavedOnly.value)
        assertTrue("the view counts the songs on the phone", exists(hasText("1 song on this phone", substring = true)))
        assertTrue("a song on the phone is listed", exists(hasText("Song 1", substring = true)))
        assertFalse("a song that only streams is not listed", exists(hasText("Song 2", substring = true)))
    }

    @Test fun onThisPhoneWithNothingSavedSaysHowToKeepASong() {
        start {
            it.entries.value = listOf(song("a-1", "Song 1", local = false))
            it.openMusicLibrary(ListenTab.Albums)
        }
        assertTrue("Music › Library has an On this phone chip", exists(hasText("On this phone")))
        press(hasText("On this phone"))
        assertTrue(
            "the empty view says how to keep a song",
            exists(hasText("Nothing on this phone yet. Download a song or an album to keep it here.")),
        )
    }

    @Test fun albumRowsSayHowRipeTheAlbumIs() {
        start {
            it.entries.value = listOf(
                song("a-1", "Song 1", local = false, seeders = 3, swarmState = "settled"),
                song("a-2", "Song 2", local = false, seeders = 5, swarmState = "settled"),
            )
            it.openMusicLibrary(ListenTab.Albums)
        }
        // The album is as ripe as its least shared song.
        assertTrue("the album row reads its ripeness", exists(hasContentDescription("Ripe. 3 copies to play from.")))
    }

    @Test fun theAlbumPageListsOnlyMeasuredFacts() {
        val model = start { it.entries.value = listOf(song("a-1", "Song 1"), song("a-2", "Song 2")) }
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()
        // No year in the catalog and no measured running time for two songs: neither is shown.
        assertTrue("the album page reads Album · 2 songs", exists(hasText("Album · 2 songs")))
    }

    @Test fun theAlbumHeartAndAlbumsYouLikeReadTheSameLike() {
        val model = start { it.entries.value = listOf(song("a-1", "Song 1"), song("a-2", "Song 2")) }
        assertTrue("Music › Home has Albums you like", exists(hasText("Albums you like")))
        assertTrue("with no like it says how to like one", exists(hasText("No liked albums yet. Tap the heart on a song.")))
        model.pushScreen(Screen.AlbumDetail(model.catalog.value.albums.single().key))
        rule.waitForIdle()
        assertTrue("the album page has a heart", exists(hasContentDescription("Like album")))
        press(hasContentDescription("Like album"))
        assertTrue("the heart likes the album's songs", model.likedSongs.value.isNotEmpty())
        assertTrue("the heart now unlikes", exists(hasContentDescription("Unlike album")))
        model.popScreen()
        rule.waitForIdle()
        assertFalse("Albums you like is no longer empty", exists(hasText("No liked albums yet. Tap the heart on a song.")))
        assertTrue("Albums you like shows the album", exists(hasText("Album A")))
    }

    @Test fun jumpBackInOpensOnTheLastSongsAlbum() {
        start {
            it.entries.value = listOf(song("a-1", "Song 1"), song("b-1", "Song 3", artist = "Artist B", album = "Album B"))
            it.recentSongs.value = listOf(SavedSongRecord(id = "r-1", title = "Song 3", artist = "Artist B", entryKey = "b-1"))
        }
        assertTrue("Music › Home has Jump back in", exists(hasText("JUMP BACK IN")))
        assertTrue("Jump back in is the last song's album", exists(hasText("Artist B · 1 song")))
    }

    @Test fun theArtistPageFollowIsTheFollowedArtistsList() {
        val model = start { it.entries.value = listOf(song("a-1", "Song 1")) }
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        assertTrue("the artist page has Follow", exists(hasText("Follow")))
        press(hasText("Follow"))
        assertEquals("Follow adds the artist", "Artist A", model.favoriteArtists.value.single().name)
        assertTrue("the button now says Following", exists(hasText("Following")))
    }

    @Test fun aBandsPageShowsItsChannelsVideosAndAMixedChannelsDoesNot() {
        val clip = Entry(
            key = "clip-1", id = "clip-1", title = "Clip 1", size = 1_000_000L, sha256 = "sha-clip", local = true,
            streamUrl = "", sourceKind = "channel", source = "band-a",
        )
        val model = start {
            it.settings.value = it.settings.value.copy(sources = listOf(SourceSpec("band-a", alias = "Band A")))
            it.entries.value = listOf(song("a-1", "Song 1", source = "band-a"), clip)
        }
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        assertTrue("a band's page has its videos", exists(hasText("Music videos and live")))
        assertTrue("the band's clip is on its page", exists(hasText("Clip 1")))

        // A channel that also holds another artist's album is not this artist's band.
        model.entries.value = listOf(song("a-1", "Song 1", source = "band-a"), song("b-1", "Song 3", artist = "Artist B", album = "Album B", source = "band-a"), clip)
        rule.waitForIdle()
        assertFalse("a mixed channel's videos are not the artist's", exists(hasText("Music videos and live")))
    }

    // Another source's saved copy of Song 3 wins the merge, so band-a's copy moves into the track's alts.
    private fun mergedAlbumB() = listOf(
        song("b-1", "Song 3", artist = "Artist B", album = "Album B", source = "band-a", local = false),
        song("c-1", "Song 3", artist = "Artist B", album = "Album B", source = "other"),
    )

    @Test fun aMixedChannelWithAMergedAlbumIsNotABand() {
        val clip = Entry(
            key = "clip-1", id = "clip-1", title = "Clip 1", size = 1_000_000L, sha256 = "sha-clip", local = true,
            streamUrl = "", sourceKind = "channel", source = "band-a",
        )
        val model = start {
            it.settings.value = it.settings.value.copy(sources = listOf(SourceSpec("band-a", alias = "Band A")))
            it.entries.value = listOf(song("a-1", "Song 1", source = "band-a")) + mergedAlbumB() + clip
        }
        val albumB = model.catalog.value.albums.single { it.album == "Album B" }
        assertEquals("band-a's copy is an alternate", listOf("b-1"), albumB.items.single().alts.map { it.key })
        model.pushScreen(Screen.ArtistDetail(fold("Artist A")))
        rule.waitForIdle()
        assertFalse("a mixed channel's videos are not the artist's", exists(hasText("Music videos and live")))
    }

    @Test fun jumpBackInFindsAnAlbumPlayedUnderItsAlternateKey() {
        start {
            it.entries.value = listOf(song("a-1", "Song 1")) + mergedAlbumB()
            it.recentSongs.value = listOf(SavedSongRecord(id = "r-1", title = "Song 3", artist = "Artist B", entryKey = "b-1"))
        }
        assertTrue("Jump Back In shows the merged album", exists(hasText("Artist B · 1 song")))
    }
}
