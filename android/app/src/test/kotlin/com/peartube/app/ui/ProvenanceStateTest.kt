package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performSemanticsAction
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.LibraryCatalog
import com.peartube.app.MusicMeta
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceInfo
import com.peartube.app.Status
import com.peartube.app.TrafficRoutes
import com.peartube.shared.formatBytes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** What the Provenance sheet says about where a file is, and what it shows when the file cannot be read. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, MusicSheetResources::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ProvenanceStateTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var model: AppModel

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

    private fun track(n: Int, local: Boolean = false, cachedBytes: Long = 0L) = Entry(
        key = "track-$n", id = "album:sample:s01e0$n", title = "Artist A · Album A", size = 1_000_000L, sha256 = "sha-$n",
        local = local, cachedBytes = cachedBytes, streamUrl = "http://127.0.0.1:8175/blob/track-$n", source = "own-channel",
        season = 1, episode = n, seriesKey = "album:sample", music = MusicMeta(title = "Song $n", artist = "Artist A"),
    )

    private fun clip(local: Boolean = false) = Entry(
        key = "clip-1", id = "clip:sample1", title = "Sample clip", size = 1_000_000L, sha256 = "sha-clip",
        local = local, streamUrl = "http://127.0.0.1:8175/blob/clip-1", source = "own-channel",
    )

    private fun status(
        channel: String = "", tracker: String = "", sources: List<SourceInfo> = emptyList(), writable: Boolean = true,
    ) = Status(
        tracker = tracker, channel = channel, writer = "w", writable = writable, blobs = "b", blobBytes = 0L, peers = 0L,
        lanPeers = 0L, routes = TrafficRoutes.Empty, lan = null, sources = sources,
    )

    private fun album(vararg entries: Entry) = LibraryCatalog.build(entries.toList()).albums.single()

    // The channel lists the file; that does not prove that a device at home holds it.
    @Test fun anUnsavedFileOnTheUsersOwnChannelIsNotSaidToBeAtHome() {
        val own = listOf(
            "channel" to status(channel = "own-channel"),
            "tracker" to status(tracker = "own-channel"),
            "primary source" to status(sources = listOf(SourceInfo("own-channel", "channel", primary = true))),
        )
        val video = LibraryCatalog.build(listOf(clip())).clips.single()
        own.forEach { (name, status) ->
            assertEquals(name, "Your library", resolveEntryOriginLabel(track(1), status))
            listOf(
                buildAlbumProvenance(album(track(1)), status, mediaInfo = null, mediaDeferred = true),
                buildVideoProvenance(video, clip(), status, mediaInfo = null, mediaDeferred = true),
            ).forEach { summary ->
                assertEquals(name, "Your library", summary.originValue)
                assertTrue("$name: ${summary.truthLine}", summary.truthLine.startsWith("Your library · "))
            }
        }
    }

    // An old tracker setting can hold another person's channel, which this phone cannot write to.
    @Test fun aMainChannelThisPhoneCannotWriteToIsNotCalledTheUsersLibrary() {
        fun label(alias: String) = resolveEntryOriginLabel(track(1), status(
            channel = "own-channel", tracker = "own-channel", writable = false,
            sources = listOf(SourceInfo("own-channel", "channel", alias = alias, primary = true)),
        ))
        assertEquals("Sample's library", label("Sample"))
        assertEquals("Main channel", label(""))
    }

    @Test fun aPartlyCachedUnsavedAlbumShowsItsCachedAmountAndThatItIsNotChecked() {
        val summary = buildAlbumProvenance(
            album(track(1, cachedBytes = 500_000L), track(2)), status(channel = "own-channel"),
            mediaInfo = null, mediaDeferred = true,
        )
        assertEquals("${formatBytes(500_000L)} of ${formatBytes(2_000_000L)} cached", summary.storageValue)
        assertEquals("Not checked yet · Not saved on this phone", summary.fitValue)
        assertTrue("no Check sources button", summary.mediaDeferred)
    }

    @Test fun anAlbumWithASavedTrackIsNotCalledUnsaved() {
        val summary = buildAlbumProvenance(
            album(track(1), track(2, local = true)), status(channel = "own-channel"), mediaInfo = null, mediaDeferred = true,
        )
        assertEquals("Not checked yet", summary.fitValue)
    }

    @Test fun aSavedAlbumThatCannotBeReadSaysSoInTheSheetAndOffersARetry() {
        val entry = track(1, local = true)
        val catalog = LibraryCatalog.build(listOf(entry))
        failedReadShowsLineAndRetry(entry) {
            AlbumDetailScreen(model, catalog.albums.single(), catalog, onBack = {}, onOpenArtist = {}, onOpenAlbum = {})
        }
    }

    @Test fun aSavedVideoThatCannotBeReadSaysSoInTheSheetAndOffersARetry() {
        val entry = clip(local = true)
        val tile = LibraryCatalog.build(listOf(entry)).clips.single()
        failedReadShowsLineAndRetry(entry) { TitleDetailScreen(model, tile, onBack = {}) }
    }

    /** No engine runs in this test, so every read of the file fails. */
    private fun failedReadShowsLineAndRetry(entry: Entry, screen: @Composable () -> Unit) {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        model = AppModel(activity.application)
        activity.setContent { PearTubeTheme { screen() } }
        rule.waitForIdle()
        val failure = runBlocking { model.loopbackApi.entryInfo(entry.key, read = true) }.exceptionOrNull()?.message
        assertNotNull("the read must fail in this test", failure)
        assertEquals("the closed screen shows the error", 0, count(hasText(UNREADABLE)))

        press(hasText("▾", substring = true) and hasClickAction())
        assertTrue("the sheet hides the failed read", appears(hasText(UNREADABLE)))
        val retry = hasText("Check sources") and hasClickAction()
        assertTrue("the sheet has no retry", appears(retry))

        press(retry)
        assertTrue("the sheet hides why the check failed", appears(hasText(failure!!)))
        assertFalse("the old error stays", count(hasText(UNREADABLE)) > 0)
        assertTrue("the retry is gone after a failed check", appears(retry))
    }

    private fun press(target: SemanticsMatcher) {
        rule.onNode(target).performSemanticsAction(SemanticsActions.OnClick)
    }

    private fun count(target: SemanticsMatcher) = rule.onAllNodes(target).fetchSemanticsNodes().size

    /** The reads run on a background thread, which the compose rule does not wait for. */
    private fun appears(target: SemanticsMatcher): Boolean {
        val deadline = System.currentTimeMillis() + 5_000
        while (count(target) == 0) {
            if (System.currentTimeMillis() > deadline) return false
            Thread.sleep(10)
        }
        return true
    }

    private companion object {
        const val UNREADABLE = "Couldn't read this file's details."
    }
}
