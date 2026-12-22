package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performClick
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ListenTab
import com.peartube.app.MusicMeta
import com.peartube.app.MusicPlayerController
import com.peartube.app.RepeatMode
import com.peartube.app.Room
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.app.toTrackItem
import com.peartube.shared.formatBytes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicLong
import kotlin.random.Random

/**
 * Music › Library's Shuffle all: where it shows, what it plays, and what happens when a shuffled track fails.
 * Only the player's JNI boundary and the offline worker are shadowed. All names are neutral test input.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, LibraryShuffleAllTest.Player::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player.NativePlayer"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class LibraryShuffleAllTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val models = mutableListOf<AppModel>()
    private lateinit var activity: ComponentActivity

    /** How a track fares: it never opens, it opens and then reports an error, or it plays. */
    enum class Outcome { CannotOpen, CannotPlay, Plays }

    /** The tracks opened first take their outcome from [first], in order; every later one gets [rest]. */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            val first = ConcurrentLinkedQueue<Outcome>()
            @Volatile var rest = Outcome.Plays
            private val handles = AtomicLong()
            private val opened = ConcurrentHashMap<Long, Outcome>()

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @JvmOverloads @Implementation
            fun openWithOptions(url: String, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, isBitTorrent: Boolean = false): Long {
                val outcome = first.poll() ?: rest
                if (outcome == Outcome.CannotOpen) return 0L
                return handles.incrementAndGet().also { opened[it] = outcome }
            }
            @JvmStatic @Implementation fun close(handle: Long) {}
            @JvmStatic @Implementation fun play(handle: Long) {}
            @JvmStatic @Implementation fun pause(handle: Long) {}
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun state(handle: Long): String =
                if (opened[handle] == Outcome.CannotPlay) {
                    """{"positionMs":0,"playing":false,"buffering":false,"ended":false,"error":"no peer answered","tracks":[]}"""
                } else {
                    """{"positionMs":500,"durationMs":120000,"playing":true,"buffering":false,"ended":false,"tracks":[]}"""
                }
        }
    }

    @After fun dispose() {
        models.forEach { model ->
            fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
            model.onCleared()
            (model.field("scope") as CoroutineScope).cancel()
            (model.worker.field("scope") as CoroutineScope).cancel()
            (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
            (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        }
        ExternalDiscoveryApi.clearnetRequestHook = null
        Player.first.clear()
        Player.rest = Outcome.Plays
    }

    private fun song(album: String, n: Int, local: Boolean = true) = Entry(
        key = "$album-$n", id = "$album-$n", title = "Artist $album · Album $album", size = 1_000_000L, sha256 = "sha-$album-$n",
        local = local, streamUrl = "http://127.0.0.1:8175/blob/$album-$n", sourceKind = "channel", season = 1, episode = n,
        music = MusicMeta(title = "Song $album$n", artist = "Artist $album"),
    )

    /** Two albums of four; the second album streams from a peer. */
    private val library = (1..4).map { song("A", it) } + (1..4).map { song("B", it, local = false) }

    private fun start(tab: ListenTab?, entries: List<Entry> = library): AppModel {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        model.entries.value = entries
        val host = PlayerHost(activity)
        activity.setContent { App(model, host) }
        model.openMusicLibrary(tab)
        rule.waitForIdle()
        return model
    }

    private fun exists(matcher: SemanticsMatcher) = rule.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()

    private val button = hasTestTag("library.shuffleAll")
    private fun shuffleAll() = rule.onNode(button)
    private fun assertShown(where: String) = assertTrue("$where has no Shuffle all", exists(button))
    private fun bounds(): Rect = shuffleAll().fetchSemanticsNode().boundsInRoot
    private fun dp(value: Float) = value * activity.resources.displayMetrics.density

    /** Read by name, so that this file also compiles, and fails, on code that has no random source to set. */
    private fun setRandom(model: AppModel, seed: Int) {
        val source = MusicPlayerController::class.java.declaredFields.firstOrNull { it.name == "shuffleRandom" }
        assertNotNull("the player has no random source to set", source)
        source!!.apply { isAccessible = true }.set(model.music, Random(seed))
    }

    private fun queued(model: AppModel) = model.musicState.value.queue.map { it.key }.toSet()
    private fun order(model: AppModel) = model.musicState.value.order

    /** Runs the main looper until [done], for work that hops through the player's background threads. */
    private fun await(what: String, done: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 10_000
        while (!done()) {
            assertTrue("Timed out waiting until $what", System.currentTimeMillis() < deadline)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(300))
            Thread.sleep(5)
        }
    }

    private fun capture(name: String) {
        rule.waitForIdle()
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/library").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        image.recycle()
    }

    private fun captureViews(layout: String) {
        val model = start(ListenTab.Albums)
        capture("$layout-albums")
        model.openMusicLibrary(ListenTab.Artists)
        capture("$layout-artists")
        model.openMusicLibrary(ListenTab.Tracks)
        capture("$layout-tracks")
        model.listenTrackFilter.value = "Album B"
        capture("$layout-tracks-filtered")
        model.listenTrackFilter.value = "no such words"
        capture("$layout-tracks-no-match")
    }

    @Test fun onAPhoneTheButtonIsFullWidthAnd48DpHigh() {
        captureViews("narrow")
        assertShown("Tracks")
        models.last().listenTrackFilter.value = ""
        rule.waitForIdle()
        assertEquals("full width between the page's edges", dp(350f), bounds().width, 1f)
        assertTrue("at least 48 dp high", bounds().height >= dp(48f) - 1f)
    }

    @Test @Config(qualifiers = "w840dp-h1000dp-xhdpi") fun onAWideWindowTheButtonKeepsItsOwnWidthOnTheLeft() {
        captureViews("wide")
        assertShown("Tracks")
        assertEquals("starts at the page's edge", dp(20f), bounds().left, 1f)
        assertTrue("its own width, not the row's", bounds().width < dp(240f))
    }

    @Test fun eachViewShufflesTheWholeLibraryFromARandomTrackAndAgainOnASecondTap() {
        val model = start(ListenTab.Albums)
        // The first seed whose order does not start at the first track, so a fixed start cannot pass.
        val seed = generateSequence(1) { it + 1 }.first { library.indices.shuffled(Random(it)).first() != 0 }
        val expected = Random(seed).let { random -> List(2) { library.indices.shuffled(random) } }
        assertNotEquals("the seed must give two different orders", expected[0], expected[1])
        for (tab in listOf(ListenTab.Albums, ListenTab.Artists, ListenTab.Tracks)) {
            model.openMusicLibrary(tab)
            rule.waitForIdle()
            assertShown(tab.name)
            setRandom(model, seed)
            for (tap in expected) {
                shuffleAll().performClick()
                rule.waitForIdle()
                assertEquals("$tab plays the seeded order", tap, order(model))
            }
            assertEquals(library.map { it.key }.toSet(), queued(model))
            assertTrue(model.musicState.value.shuffle)
            assertEquals("Library", model.musicState.value.sourceLabel)
        }
    }

    @Test fun theLibraryOpensOnAlbumsFirstAndThenOnTheViewUsedLast() {
        val model = start(tab = null)
        fun chip(label: String) = rule.onNode(hasText(label) and hasClickAction() and hasAnyAncestor(hasScrollAction()))
        chip("Albums").assertIsSelected()
        assertShown("the first view")
        chip("Liked").performClick()
        rule.waitForIdle()
        model.selectRoomTab(Room.Music, 0)
        rule.waitForIdle()
        model.openMusicLibrary()
        rule.waitForIdle()
        chip("Liked").assertIsSelected()
    }

    @Test fun likedKeepsItsOwnActionsAndAnEmptyLibraryHasNoRow() {
        val model = start(ListenTab.Albums)
        assertShown("Albums")
        model.openMusicLibrary(ListenTab.Liked)
        rule.waitForIdle()
        assertFalse("Liked keeps its own Play and Shuffle", exists(button))
        model.openMusicLibrary(ListenTab.Tracks)
        model.entries.value = emptyList()
        rule.waitForIdle()
        assertFalse("nothing to shuffle", exists(button))
    }

    @Test fun onThisPhoneShufflesOnlySavedSongsWithItsOwnCountLine() {
        val model = start(ListenTab.Tracks)
        model.listenSavedOnly.value = true
        rule.waitForIdle()
        assertShown("On this phone")
        shuffleAll().performClick()
        rule.waitForIdle()
        assertEquals(setOf("A-1", "A-2", "A-3", "A-4"), queued(model))
        assertTrue(exists(hasText("4 songs on this phone", substring = true)))
        assertFalse("one count, not two", exists(hasText("4 songs")))
    }

    @Test fun onThisPhoneAFilterWithNoMatchShowsZeroBesideTheButtonInPlace() {
        val model = start(ListenTab.Tracks)
        model.listenSavedOnly.value = true
        model.listenTrackFilter.value = "Song A2"
        rule.waitForIdle()
        assertShown("On this phone")
        val before = bounds()
        assertTrue("the count of the narrowed list", exists(hasText("1 song")))
        assertTrue("the line above the list shows only the size", exists(hasText(formatBytes(1_000_000L))))
        assertFalse("one count, not two", exists(hasText("matching", substring = true)))
        // Album B is in the library, but not on this phone.
        model.listenTrackFilter.value = "Album B"
        rule.waitForIdle()
        shuffleAll().assertIsNotEnabled()
        assertTrue("no match shows a zero", exists(hasText("0 songs")))
        assertEquals("the button does not move or resize", before, bounds())
    }

    @Test fun theFilterNarrowsThePoolAndNoMatchDisablesTheButtonInPlace() {
        val model = start(ListenTab.Tracks)
        assertShown("Tracks")
        assertFalse("no count for the whole list", exists(hasText("8 songs")))
        model.listenTrackFilter.value = "Album B"
        rule.waitForIdle()
        assertTrue("the count of the narrowed list", exists(hasText("4 songs")))
        shuffleAll().assertIsEnabled().performClick()
        rule.waitForIdle()
        assertEquals(setOf("B-1", "B-2", "B-3", "B-4"), queued(model))

        val before = bounds()
        model.listenTrackFilter.value = "no such words"
        rule.waitForIdle()
        shuffleAll().assertIsNotEnabled()
        assertEquals("the button does not move or resize", before, bounds())
        assertTrue(exists(hasText("0 songs")))

        // The words narrow Tracks only: Albums still lists, and shuffles, everything.
        model.openMusicLibrary(ListenTab.Albums)
        rule.waitForIdle()
        shuffleAll().performClick()
        rule.waitForIdle()
        assertEquals(library.size, queued(model).size)
    }

    @Test fun oneSongPlays() {
        val model = start(ListenTab.Tracks, listOf(song("A", 1)))
        assertShown("Tracks")
        shuffleAll().performClick()
        await("the one song plays") { model.musicState.value.positionMs == 500L }
        assertEquals("A-1", model.musicState.value.currentTrack?.key)
    }

    private fun play(model: AppModel, startIndex: Int = -1) =
        model.music.playTrackList(model.catalog.value.allTracks.map { it.toTrackItem() }, startIndex, "Library", shuffleOn = true)

    @Test fun aShuffledTrackThatFailsGivesWayToTheNext() {
        // Repeat one must not hold the queue on a track that cannot play.
        for (repeat in listOf(RepeatMode.Off, RepeatMode.One)) {
            val model = start(ListenTab.Tracks)
            while (model.musicState.value.repeat != repeat) model.music.cycleRepeat()
            Player.first += listOf(Outcome.CannotOpen, Outcome.CannotPlay)
            play(model)
            await("a track plays or the queue stops") { model.musicState.value.run { positionMs == 500L || error != null } }
            assertNull(model.musicState.value.error)
            assertEquals("the third track plays", 2, model.musicState.value.index)
        }
    }

    @Test fun shufflingStopsWithTheErrorAfterFiveSkipsInARow() {
        val model = start(ListenTab.Tracks)
        Player.rest = Outcome.CannotPlay
        play(model)
        await("the error shows") { model.musicState.value.error != null }
        repeat(5) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600)); Thread.sleep(20) }
        assertNotNull(model.musicState.value.error)
        assertEquals("the sixth track holds the error", 5, model.musicState.value.index)
    }

    @Test fun aTrackTheUserTappedShowsItsErrorInsteadOfAnotherSong() {
        val model = start(ListenTab.Tracks)
        val tapped = model.catalog.value.allTracks[2].entry.key
        Player.rest = Outcome.CannotPlay
        play(model, startIndex = 2)
        await("the error shows") { model.musicState.value.error != null }
        assertEquals(tapped, model.musicState.value.currentTrack?.key)
    }
}
