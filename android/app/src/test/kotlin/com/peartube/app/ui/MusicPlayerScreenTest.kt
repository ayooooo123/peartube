package com.peartube.app.ui

import android.app.Application
import android.content.res.Resources
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.inspector.WindowInspector
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.height
import androidx.compose.material3.R as MaterialR
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.unit.dp
import com.peartube.app.AppModel
import com.peartube.app.BottomCompanion
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.GLOBAL_RADIO_SOURCE_LABEL
import com.peartube.app.MusicState
import com.peartube.app.RepeatMode
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.TrackItem
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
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
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowResources
import org.robolectric.util.ReflectionHelpers.ClassParameter

// These unit tests do not package Android resources. Supply only the sheet's accessibility strings.
@Implements(Resources::class)
class MusicSheetResources : ShadowResources() {
    @RealObject private lateinit var resources: Resources

    @Implementation
    fun getString(id: Int): String = when (id) {
        androidx.compose.ui.R.string.close_sheet -> "Close sheet"
        MaterialR.string.m3c_bottom_sheet_pane_title -> "Bottom Sheet"
        MaterialR.string.m3c_bottom_sheet_dismiss_description -> "Dismiss bottom sheet"
        MaterialR.string.m3c_bottom_sheet_drag_handle_description -> "Drag handle"
        MaterialR.string.m3c_bottom_sheet_expand_description -> "Expand bottom sheet"
        MaterialR.string.m3c_bottom_sheet_collapse_description -> "Collapse bottom sheet"
        else -> Shadow.directlyOn(resources, Resources::class.java, "getString", ClassParameter.from(Int::class.java, id))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, MusicSheetResources::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class MusicPlayerScreenTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var model: AppModel
    private var full by mutableStateOf(true)
    private var openedArtist = ""
    private var openedAlbum = ""
    private val state get() = model.musicState.value
    private val first = TrackItem(
        entry = Entry(key = "song-1", id = "song-1", title = "Song 1", size = 1_000_000L, sha256 = "", local = false,
            sourceKind = "channel", streamUrl = "", swarmState = "discovering", healthOpen = true),
        title = "Song 1", artist = "Artist A", album = "Album A", albumKey = "album-a", hue = 36, seed = 1L,
    )
    private val second = first.copy(entry = first.entry.copy(key = "song-2"), title = "Song 2")

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @After fun close() {
        ExternalDiscoveryApi.clearnetRequestHook = null
        if (!::model.isInitialized) return
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
    }

    private fun show(track: TrackItem = first, source: String = "Album A", library: List<Entry> = emptyList()) {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
        model = AppModel(activity.application)
        model.entries.value = library
        @Suppress("UNCHECKED_CAST")
        val music = model.music.field("_state") as MutableStateFlow<MusicState>
        music.value = MusicState(queue = listOf(track, second), order = listOf(0, 1), index = 0,
            sourceLabel = source, playing = true, durationMs = 120_000, audioCodec = "opus")
        activity.setContent {
            PearTubeTheme {
                if (full) {
                    MusicPlayerFullScreen(model, onClose = { full = false },
                        onOpenArtist = { openedArtist = it }, onOpenAlbum = { openedAlbum = it })
                } else {
                    CompanionStage(model, BottomCompanion.Music, { full = true }, Modifier.height(64.dp))
                }
            }
        }
        rule.waitForIdle()
    }

    // Modal sheets are separate windows. Draw in window order so the player remains visible behind them.
    private fun capture(frame: String) {
        rule.waitForIdle()
        val image = rule.runOnIdle {
            val windows = WindowInspector.getGlobalWindowViews().filter { it.isShown }
            val base = windows.first()
            Bitmap.createBitmap(base.width, base.height, Bitmap.Config.ARGB_8888).also { bitmap ->
                val canvas = Canvas(bitmap)
                windows.forEach { it.draw(canvas) }
            }
        }
        File("build/music-player").apply { mkdirs() }.resolve("at-$frame.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        image.recycle()
    }

    private fun button(label: String) = rule.onNodeWithContentDescription(label)
    private fun text(label: String) = rule.onNodeWithText(label)

    private fun claims(words: String) = rule.onAllNodes(hasContentDescription(words, substring = true, ignoreCase = true),
        useUnmergedTree = true).fetchSemanticsNodes().size

    @Test fun aSavedSongPlaysWithNoLineAboutCopies() {
        // What an engine reports for a closed file: 'discovering', though no lookup runs.
        val saved = first.copy(entry = first.entry.copy(local = true, healthOpen = false))
        show(saved, library = listOf(saved.entry))
        capture("saved")
        text("Artist A").assertIsDisplayed()
        assertEquals("the player claims a running check", 0, claims("checking"))
        assertEquals("the player repeats that a playing song is here", 0, claims("On this phone"))
    }

    @Test fun theLibraryEntryDecidesTheLineAndNotTheQueuedCopy() {
        val settled = first.entry.copy(swarmState = "settled", seeders = 2)
        show(first, library = listOf(settled))
        button("Ripe. 2 copies to play from.").assertIsDisplayed()
        // The song was saved after it was queued.
        rule.runOnIdle { model.entries.value = listOf(settled.copy(local = true, swarmState = "discovering")) }
        rule.waitForIdle()
        assertEquals("the queued copy decides", 0, claims("checking") + claims("Ripe."))
        button("More for Song 1").performClick()
        text("Song details").performClick()
        text("Saved on device").assertIsDisplayed()
    }

    @Test fun aQueuedCopyThatTheLibraryDoesNotConfirmMakesNoClaim() {
        show(first, library = listOf(first.entry.copy(healthOpen = false)))
        assertEquals("a resting song claims a running check", 0, claims("checking"))
        rule.runOnIdle { model.entries.value = emptyList() }
        rule.waitForIdle()
        assertEquals("a song that left the library claims a running check", 0, claims("checking"))
    }

    @Test fun playerKeepsTransportAndOnlyOffersLyricsFromASource() {
        show(library = listOf(first.entry))
        capture("13")
        capture("13b")
        text("Playing from Album A").assertIsDisplayed()
        button("Still checking who has a copy.").assertIsDisplayed()
        for (control in listOf("Previous", "Pause", "Next", "Cast to TV", "Like song", "Up next", "More for Song 1")) {
            button(control).assertIsDisplayed()
        }
        button("Lyrics").assertDoesNotExist()
        text("Lyrics").assertDoesNotExist()
        text("Shuffle").assertDoesNotExist()
        button("Stop playback").assertDoesNotExist()
        rule.onNodeWithTag("player.scrubber").performTouchInput { click(center) }
        rule.waitForIdle()
        assertTrue(state.positionMs in 59_800L..60_200L)
        text("Jump back to 0:00").performClick()
        assertEquals(0L, state.positionMs)
        button("Pause").performClick()
        assertFalse(state.playing)
        text("Artist A").performClick()
        assertTrue(openedArtist.isNotBlank())
    }

    @Test fun queueLivesAboveThePlayerAndEditsOnlyTheUpcomingTracks() {
        show()
        rule.onNode(hasContentDescription("Up next", substring = true, ignoreCase = true)).performClick()
        capture("13c")
        text("Shuffle").assertIsDisplayed().performClick()
        assertTrue(state.shuffle)
        text("Repeat").performClick()
        assertEquals(RepeatMode.All, state.repeat)
        text("Autoplay").performClick()
        assertFalse(state.autoplay)
        button("Remove Song 2").performClick()
        assertEquals(0, state.upNextCount)
        assertEquals(first.key, state.currentTrack?.key)
        text("Clear").assertDoesNotExist()
    }

    @Test fun longPressOpensSongMenuAndDetailsWithoutChangingPlayback() {
        show()
        rule.onNodeWithTag("player.artwork_stage").performTouchInput { longClick() }
        capture("18")
        for (action in listOf("Play next", "Add to queue", "Start radio", "Download", "Find lossless", "Go to album", "Go to artist")) {
            text(action).assertIsDisplayed()
        }
        text("Not for me").assertDoesNotExist()
        text("Share or copy link").assertDoesNotExist()
        text("Copy link").assertDoesNotExist()
        text("Song details").performClick()
        for (field in listOf("Format", "Source", "Duration")) text(field).assertIsDisplayed()
        assertTrue(state.playing)
    }

    @Test fun menuCanQueueTheCurrentSongNextOrLastAndOpenItsAlbum() {
        show()
        button("More for Song 1").performClick()
        text("Play next").performClick()
        assertEquals(listOf(first, first, second), state.orderedTracks)
        button("More for Song 1").performClick()
        text("Add to queue").performClick()
        assertEquals(listOf(first, first, second, first), state.orderedTracks)
        button("More for Song 1").performClick()
        text("Go to album").performClick()
        assertEquals(first.albumKey, openedAlbum)
    }

    @Test fun radioAndStreamingActionsFollowTheCurrentSource() {
        show(first.copy(externalStreamSource = "Stream", externalSaveUrl = "https://example.org/song"), GLOBAL_RADIO_SOURCE_LABEL)
        button("More for Song 1").performClick()
        text("Share or copy link").performClick()
        for (action in listOf("Not for me", "Save to Library", "Open source", "Share link", "Copy link")) text(action).assertIsDisplayed()
        text("Download").assertDoesNotExist()
        button("Still checking who has a copy.").assertDoesNotExist()
    }

    @Test fun swipeDownMinimizesThenTheSameGestureOnTheMiniStopsPlayback() {
        show()
        button("Up next").assertIsDisplayed()
        rule.onNodeWithTag("player.artwork_stage").performTouchInput { swipeDown() }
        rule.waitForIdle()
        assertFalse(full)
        assertTrue(state.playing)
        text("Song 1").performTouchInput { swipe(center, center + Offset(0f, 160f)) }
        rule.waitForIdle()
        assertFalse(state.hasQueue)
    }
}
