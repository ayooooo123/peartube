package com.peartube.app.ui

import android.app.Application
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.MusicMeta
import com.peartube.app.PinnedItem
import com.peartube.app.ShadowLanTvDiscovery
import com.peartube.app.Status
import com.peartube.app.VaultStatus
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED

/** Records the calls that change what is stored; every other call fails, so the test's own lists stay on screen. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowRemovalEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        if (method !in setOf("remove", "pin", "clearCache")) {
            // With a refusal under test, no later call answers, so only the refused change can report an error.
            if (refusal != null) return COROUTINE_SUSPENDED
            throw WorkerException("not in this test: $method")
        }
        // "pin" both keeps and releases a file; only its "on" flag tells which.
        calls += listOfNotNull(method, params.optString("key"), params.opt("on")).joinToString(" ")
        refusal?.let { throw WorkerException(it) }
        return JSONObject()
    }

    companion object {
        val calls = CopyOnWriteArrayList<String>()

        /** What the engine answers to a change, or null when it accepts it. */
        @Volatile var refusal: String? = null
    }
}

/** The one Storage sheet, opened from its number on the real Settings screen. Titles and sizes are test inputs. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowRemovalEngineBridge::class, ShadowLanTvDiscovery::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.LanTvCastClient"],
)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PhoneStorageListTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity
    private lateinit var model: AppModel

    @Before fun start() {
        ShadowRemovalEngineBridge.calls.clear()
        ShadowRemovalEngineBridge.refusal = null
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
        // The dialog needs the linked Material resources, as in SettingsRoomTest.
        val resources = File("build/intermediates/linked_resources_binary_format/debug/processDebugResources")
            .listFiles()!!.single { it.extension == "ap_" }
        activity.assets.javaClass.getMethod("addAssetPath", String::class.java).invoke(activity.assets, resources.absolutePath)
        model = AppModel(activity.application)
    }

    @After fun dispose() {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        activity.finish()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ShadowLanTvDiscovery.found = null
    }

    @Test fun ownedTitlesAreListedLargestFirstWithAnAlbumAsOneRow() {
        val album = (1..3).map { song(it, 100 * MB) }
        show(listOf(movie("Movie Small", 200 * MB)) + album + movie("Movie Large", 6_100 * MB), ownedBytes = 6_600 * MB)
        val titles = listOf("Movie Large", "Artist A · Album A", "Movie Small")
        await("the album row", hasText("Saved here · Music · Artist A · 3 songs"))
        for (title in titles) rule.onNodeWithText(title).performScrollTo().assertIsDisplayed()
        // Each size is on its row and on the chip of its kind, so only the row's exact text counts.
        for (size in listOf("6.1 GB", "300.0 MB", "200.0 MB")) rule.onNodeWithText(size).assertExists()
        val tops = titles.map { rule.onNodeWithText(it).fetchSemanticsNode().positionInRoot.y }
        assertEquals("largest first", tops.sorted(), tops)
        rule.onNodeWithText("3 titles · 6.6 GB · biggest first").assertExists()
        assertFalse("nothing is missing", exists(hasText(UNNAMED)))
    }

    @Test fun ownedBytesWithoutATitleAreOneRowWithNoDelete() {
        show(listOf(movie("Movie A", 1_000 * MB)), ownedBytes = 1_250 * MB)
        await("the row for files with no title", hasText(UNNAMED))
        rule.onNodeWithText("250.0 MB").assertExists()
        rule.onNodeWithContentDescription("Delete from library: Movie A").assertExists()
        assertFalse(exists(hasContentDescription(UNNAMED, substring = true)))
        // The engine's totals can be older than the list. That is not a gap.
        show(listOf(movie("Movie A", 1_000 * MB)), ownedBytes = 900 * MB)
        awaitTrue("end of the row") { !exists(hasText(UNNAMED)) }
    }

    @Test fun aFileFetchedOnlyToPlayHasNoRemove() {
        val played = movie("Movie Played", 70 * MB, writer = OTHER, source = OTHER).copy(local = false, cachedBytes = 30 * MB)
        val absent = movie("Movie Absent", 60 * MB, writer = OTHER, source = OTHER).copy(local = false, cachedBytes = 0L)
        show(listOf(movie("Movie Owned", 100 * MB), played, absent), ownedBytes = 100 * MB)
        await("the played title", hasText("Movie Played"))
        rule.onNodeWithText("30.0 MB").assertExists()
        rule.onNodeWithText("1 title · 100.0 MB · biggest first").assertExists()
        assertFalse("a temporary file has an action", exists(hasContentDescription("Movie Played", substring = true)))
        // Row 15: the phone never presents a title it does not hold as if it did. It says so and offers to fetch it.
        await("the honest label for a title this phone does not hold", hasText("Streaming from a holder", substring = true))
        rule.onNodeWithContentDescription("Save to this phone: Movie Absent").assertExists()
    }

    @Test fun aRunningDownloadIsFirstAndItsProgressIsNotAGap() {
        val getting = movie("Movie Getting", 500 * MB, writer = OTHER, source = OTHER)
            .copy(local = false, cachedBytes = 0L, pinned = true)
        model.pinnedItems.value = listOf(pin(getting, held = 100 * MB))
        show(listOf(movie("Movie Large", 900 * MB), getting), ownedBytes = 900 * MB, heldBytes = 180 * MB)
        await("the progress", hasText("Getting, 100.0 MB of 500.0 MB", substring = true))
        val tops = listOf("Movie Getting", "Movie Large").map { rule.onNodeWithText(it).fetchSemanticsNode().positionInRoot.y }
        assertEquals("the download is first", tops.sorted(), tops)
        assertFalse("progress is not a gap", exists(hasText(UNNAMED)))
    }

    @Test fun anAlbumHasAnotherCopyOnlyWhenEverySongHasOne() {
        val seen = song(1, 100 * MB).copy(healthOpen = true, seeders = 1)
        show(listOf(seen, song(2, 100 * MB)), ownedBytes = 200 * MB)
        val remove = hasContentDescription("Delete from library: Artist A · Album A")
        await("the delete button", remove)
        rule.onNode(remove).performScrollTo().performClick()
        await("the warning", hasText("No other copy seen right now"))
        rule.onNodeWithText("Keep on this phone").performClick()
        settle()

        model.entries.value = listOf(seen, song(2, 100 * MB).copy(healthOpen = true, seeders = 1))
        settle()
        rule.onNode(remove).performScrollTo().performClick()
        await("the plain question", hasText("Remove Artist A · Album A?"))
    }

    @Test fun aLockedVaultShowsNoPrivateTitle() {
        model.vaultStatus.value = VaultStatus(configured = true, locked = true)
        val entries = listOf(
            movie("Movie Public", 100 * MB),
            movie("Movie Private", 300 * MB).copy(isPrivate = true),
            movie("Movie Sealed", 200 * MB).copy(isPrivate = true, locked = true),
        )
        // Its title left the library, so nothing says whether it was private.
        model.pinnedItems.value = listOf(pin(movie("Movie Lost", 20 * MB, writer = OTHER), held = 20 * MB))
        show(entries, ownedBytes = 600 * MB, heldBytes = 20 * MB)
        await("the public title", hasText("Movie Public"))
        rule.onNodeWithText("Locked items").assertExists()
        rule.onNodeWithText("3 items · Unlock your vault to see them").assertExists()
        rule.onNodeWithText("520.0 MB").assertExists()
        for (title in listOf("Movie Private", "Movie Sealed", "Movie Lost")) {
            assertFalse("$title shows while locked", exists(hasText(title, substring = true)))
            assertFalse("$title is read out while locked", exists(hasContentDescription(title, substring = true)))
        }
        assertFalse("locked bytes are explained", exists(hasText(UNNAMED)))
    }

    @Test fun removingAnOwnedTitleAsksFirstThenUsesOnlyTheLibraryDelete() {
        // An owned file can be pinned too; it still goes through the library delete.
        val movie = movie("Movie A", 100 * MB).copy(pinned = true)
        show(listOf(movie), ownedBytes = 100 * MB)
        val remove = hasContentDescription("Delete from library: Movie A")
        await("the delete button", remove)
        rule.onNode(remove).performScrollTo().performClick()
        await("the warning", hasText("No other copy seen right now"))
        rule.onNodeWithText("This removes it from every device. It deletes the only copy on this device.").assertExists()
        rule.onNodeWithText("Keep on this phone").performClick()
        settle()
        assertTrue("Keep changed something: ${calls()}", calls().isEmpty())

        rule.onNode(remove).performScrollTo().performClick()
        await("the dialog", hasText("Remove anyway"))
        rule.onNodeWithText("Remove anyway").performClick()
        awaitTrue("the library delete") { calls().isNotEmpty() }
        settle()
        assertEquals(listOf("remove ${movie.key}"), calls())
    }

    @Test fun aRemoveTheEngineRefusesKeepsTheTitleAndReportsWhy() {
        val movie = movie("Movie A", 100 * MB)
        show(listOf(movie), ownedBytes = 100 * MB)
        val remove = hasContentDescription("Delete from library: Movie A")
        await("the delete button", remove)
        ShadowRemovalEngineBridge.refusal = "The file is in use"
        rule.onNode(remove).performScrollTo().performClick()
        await("the dialog", hasText("Remove anyway"))
        rule.onNodeWithText("Remove anyway").performClick()
        awaitTrue("the engine's reason") { model.error.value == "The file is in use" }
        settle()
        assertEquals(listOf("remove ${movie.key}"), calls())
        assertTrue("the title left the list", exists(remove))
        assertFalse("the app says it removed the title", model.notice.value.orEmpty().startsWith("Removed"))
    }

    @Test fun removingAnotherChannelsTitleOnlyUnpinsIt() {
        val movie = movie("Movie B", 100 * MB, writer = OTHER, source = OTHER).copy(pinned = true)
        model.pinnedItems.value = listOf(pin(movie, held = movie.size))
        show(listOf(movie), heldBytes = 100 * MB)
        val remove = hasContentDescription("Remove: Movie B")
        await("the remove button", remove)
        rule.onNode(remove).performScrollTo().performClick()
        await("the dialog", hasText("Remove anyway"))
        rule.onNodeWithText("Remove anyway").performClick()
        awaitTrue("the unpin") { calls().isNotEmpty() }
        settle()
        assertEquals(listOf("pin ${movie.key} false"), calls())
    }

    @Test fun titlesPastTheFirstThirtyOpenFromTheMoreRow() {
        val movies = (1..32).map { movie("Movie %02d".format(it), (100L - it) * MB) }
        show(movies, ownedBytes = movies.sumOf { it.size })
        await("the more row", hasText("+2 more"))
        assertFalse(exists(hasText("Movie 32")))
        rule.onNodeWithText("+2 more").performScrollTo().performClick()
        await("the last title", hasText("Movie 32"))
        assertFalse(exists(hasText("+2 more")))
    }

    @Test fun aLockedRemoteTitleIsNotOfferedInTheSheet() {
        // The device vault is open; this title is locked by its own channel (a subscriber lock).
        val locked = movie("Movie Locked", 900 * MB).copy(local = false, cachedBytes = 0L, locked = true)
        show(listOf(locked))
        settle()
        assertFalse("a locked title is never named in the sheet", exists(hasText("Movie Locked")))
        rule.onNodeWithContentDescription("Save to this phone: Movie Locked").assertDoesNotExist()
    }

    @Test fun savingAnAlbumFromTheSheetPinsEveryFile() {
        // Three songs the phone holds none of, so the album streams from a holder.
        val album = (1..3).map { song(it, 100 * MB).copy(local = false, cachedBytes = 0L) }
        show(album)
        await("the album row", hasText("Streaming from a holder", substring = true))
        rule.onNodeWithContentDescription("Save to this phone: Artist A · Album A").performScrollTo().performClick()
        awaitTrue("three pins") { calls().count { it.startsWith("pin ") } == 3 }
        settle()
        assertEquals("Save pins every file the row sizes", 3, calls().count { it.startsWith("pin ") })
    }

    // ---- Helpers ----

    private fun show(entries: List<Entry>, ownedBytes: Long = 0L, heldBytes: Long = 0L) {
        model.settingsWorkspaceName.value = "Media"
        model.status.value = Status.from(JSONObject().put("blobBytes", ownedBytes).put("pinnedBytes", heldBytes))
            .copy(channel = CHANNEL, writer = WRITER, writable = true)
        model.entries.value = entries
        activity.setContent { SettingsScreen(model) }
        settle()
        // The list lives in the sheet now; open it from the one storage number.
        rule.onNodeWithContentDescription("Storage").performScrollTo().performClick()
        settle()
        await("the storage sheet", hasText("Make my library available"))
    }

    private fun calls(): List<String> = ShadowRemovalEngineBridge.calls.toList()

    private fun exists(matcher: SemanticsMatcher) = rule.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()

    private fun settle() {
        shadowOf(Looper.getMainLooper()).idle()
        rule.waitForIdle()
    }

    /** The catalog and the engine calls run off the main thread. */
    private fun awaitTrue(what: String, condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!condition() && System.nanoTime() < deadline) {
            settle()
            Thread.sleep(10)
        }
        assertTrue("no $what", condition())
    }

    private fun await(what: String, matcher: SemanticsMatcher) = awaitTrue(what) { exists(matcher) }

    private fun movie(title: String, size: Long, writer: String = WRITER, source: String = CHANNEL): Entry {
        val id = "clip:" + title.lowercase().replace(" ", "")
        return Entry(
            key = "$id/$writer/blobs:0", id = id, title = title, size = size, sha256 = "sha-$id", local = true,
            cachedBytes = size, streamUrl = "", source = source, sourceKind = "channel",
        )
    }

    private fun pin(e: Entry, held: Long) =
        PinnedItem(key = e.key, id = e.id, title = e.title, size = e.size, localBytes = held, at = 1L)

    private fun song(number: Int, size: Long): Entry {
        val id = "album:one:s01e0$number"
        return Entry(
            key = "$id/$WRITER/blobs:$number", id = id, title = "Artist A · Album A", size = size, sha256 = "sha-$id", local = true,
            cachedBytes = size, streamUrl = "", source = CHANNEL, sourceKind = "channel", season = 1, episode = number,
            seriesKey = "album:one", music = MusicMeta("Song $number", "Artist A"),
        )
    }

    private companion object {
        const val MB = 1_000_000L
        const val CHANNEL = "channel-a"
        const val WRITER = "writer-a"
        const val OTHER = "other-b"
        const val UNNAMED = "Files PearTube can't name"
    }
}
