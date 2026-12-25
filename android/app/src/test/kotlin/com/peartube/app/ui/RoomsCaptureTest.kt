package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.inspector.WindowInspector
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.LayoutDirection
import com.peartube.app.AcquireJob
import com.peartube.app.AppModel
import com.peartube.app.BottomCompanion
import com.peartube.app.BottomCompanionTest
import com.peartube.app.Entry
import com.peartube.app.MusicQueue
import com.peartube.app.MusicState
import com.peartube.app.PinnedItem
import com.peartube.app.Room
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.Status
import com.peartube.app.StorageBreakdown
import com.peartube.app.StorageDirUsage
import com.peartube.app.TrackItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.Instant

/**
 * The four rooms on the phone bar, the folded bar while music plays, the ⋮ More sheet, and the room that a
 * restart opens. Every title and number on screen comes from [FIXTURE], measured on the relay.
 * Each capture is saved as a PNG under build/rooms/ (390 x 600 dp at 2x).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h600dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class RoomsCaptureTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity
    private val models = mutableListOf<AppModel>()
    private val previousStyle = NavbarLabState.style

    private var current by mutableStateOf(ISLAND_ROOMS.first().room)
    private var expanded by mutableStateOf(false)
    private var live by mutableStateOf<BottomCompanion>(BottomCompanion.None)
    private var direction by mutableStateOf(LayoutDirection.Ltr)
    private val picks = mutableListOf<String>()
    private val opened = mutableListOf<String>()

    @After fun dispose() {
        NavbarLabState.style = previousStyle
        models.forEach(::release)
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

    private fun newActivity() {
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
    }

    private fun newModel(): AppModel = AppModel(activity.application).also { models += it }

    /** Closes every open model, as an app restart does, so none of them writes the saved room afterwards. */
    private fun restart(): AppModel {
        models.forEach(::release)
        models.clear()
        return newModel()
    }

    private fun show(music: MusicState? = null, setUp: (AppModel) -> Unit = {}) {
        NavbarLabState.style = NavbarStyle.OpticalLoupe
        newActivity()
        if (music != null) File(activity.filesDir, "music-state.json").writeText(MusicQueue.toJson(music).toString())
        val model = newModel()
        setUp(model)
        live = if (music != null) BottomCompanionTest().companion(music = music) else BottomCompanion.None
        activity.setContent {
            CompositionLocalProvider(LocalLayoutDirection provides direction) {
                Box(Modifier.fillMaxSize().background(Bg)) {
                    PearlOrbNavigator(
                        model, current, expanded, { expanded = it }, null, false, live, 0,
                        { room -> picks += room.name; current = room },
                        { opened += "music player" }, { opened += "add" }, { opened += "tvs" },
                        { opened += "sharing" }, { opened += "settings" },
                    )
                }
            }
        }
        rule.waitForIdle()
    }

    private fun capture(name: String) {
        rule.waitForIdle()
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/rooms").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        assertClaimsSettled(name)
    }

    /** Draws every shown window, so the capture includes the Material3 sheet's own window. */
    private fun captureWindows(name: String) {
        rule.waitForIdle()
        val root = activity.window.decorView
        val image = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle {
            val canvas = Canvas(image)
            WindowInspector.getGlobalWindowViews().filter { it.isShown }.forEach { it.draw(canvas) }
        }
        File("build/rooms").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        assertClaimsSettled(name)
    }

    /** The linked Material resources, without packaging the worklet assets, as in PhoneStorageListTest. */
    private fun linkMaterialResources() {
        val resources = File("build/intermediates/linked_resources_binary_format/debug/processDebugResources")
            .listFiles()!!.single { it.extension == "ap_" }
        activity.assets.javaClass.getMethod("addAssetPath", String::class.java).invoke(activity.assets, resources.absolutePath)
    }

    /** A label inside the open Storage sheet, scoped so the page behind it cannot match. */
    private fun sheet(label: String) =
        rule.onNode(hasText(label, substring = true) and hasAnyAncestor(hasTestTag("storage.sheet")))

    private val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)

    @Test fun theBarShowsMusicWatchCreatorsAndSearch() {
        show()
        ISLAND_ROOMS.forEachIndexed { index, slot ->
            current = slot.room
            capture("bar-room-$index")
        }
        assertEquals(listOf("Music", "Watch", "Creators", "Search"), ISLAND_ROOMS.map { it.label })
        assertEquals("Music opens first", "Music", Room.entries.first().name)
        current = ISLAND_ROOMS.first().room
        rule.waitForIdle()
        rule.onNode(tab and hasContentDescription("Music")).assertIsSelected()
    }

    @Test fun aTapOnEachRoomOpensItInEitherDirection() {
        show()
        for (layout in LayoutDirection.entries) {
            direction = layout
            rule.waitForIdle()
            for (label in listOf("Watch", "Creators", "Search", "Music")) {
                rule.onNode(tab and hasContentDescription(label)).performClick()
                rule.waitForIdle()
            }
            assertEquals("$layout: each tap opens the room it names", listOf("Watch", "Creators", "Search", "Music"), picks)
            picks.clear()
        }
    }

    @Test fun theFoldedBarShowsTheRoomBesideTheSongThatPlays() {
        val playing = fixture.single { it.kind == "playing" }
        val title = playing.text("title")
        val artist = playing.text("artist")
        val track = TrackItem(
            entry = Entry(key = "t1", id = "track:1", title = title, size = 1L, sha256 = "sha", local = true, streamUrl = ""),
            title = title,
            artist = artist,
            album = playing.text("album"),
            albumKey = "album:1",
            hue = 210,
            seed = 7L,
        )
        // No duration was measured, so the song shows no progress.
        show(music = MusicState(queue = listOf(track), order = listOf(0), index = 0, playing = true))
        capture("bar-folded-music")
        rule.onNodeWithTag("nav.anchor").assertIsDisplayed()
        rule.onNodeWithText("Music").assertIsDisplayed()
        rule.onNodeWithText(title).assertIsDisplayed()
        rule.onNodeWithText(artist).assertIsDisplayed()
    }

    @Test fun theMoreSheetListsDownloadsAndTheFourPlacesThatMovedThere() {
        val jobs = fixture.filter { it.kind == "job" && it.has("title") }.mapIndexed { index, job ->
            val size = job.long("sizeBytes")
            AcquireJob(jobId = "job-$index", title = job.text("title"), status = job.text("status"), bytes = size, total = size)
        }
        val pins = fixture.filter { it.kind == "pin" && it.has("title") }.mapIndexed { index, pin ->
            PinnedItem(
                key = "pin-$index", id = "", title = pin.text("title"),
                size = pin.long("sizeBytes"), localBytes = pin.long("heldBytes"), at = index.toLong(),
            )
        }
        show { model ->
            model.acquireJobs.value = jobs
            model.pinnedItems.value = pins
        }
        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        capture("more-sheet")
        rule.onNodeWithText("DOWNLOADS").assertIsDisplayed()
        // Newest first: the relay lists its jobs oldest first. The fixture holds no downloads, so this capture shows the empty list.
        jobs.asReversed().forEach { rule.onNodeWithText(it.title).assertIsDisplayed() }
        if (jobs.isEmpty() && pins.isEmpty()) rule.onNodeWithText("Nothing downloading").assertIsDisplayed()
        rule.onNodeWithText("ALSO HERE").assertIsDisplayed()

        val places = listOf("TVs" to "tvs", "Add a link" to "add", "Settings" to "settings", "Sharing" to "sharing")
        for ((label, screen) in places) {
            if (!expanded) rule.onNodeWithTag(ContractIds.navMenu).performClick()
            rule.waitForIdle()
            rule.onNodeWithText(label).performClick()
            rule.waitForIdle()
            assertEquals("$label opens its screen", screen, opened.lastOrNull())
            assertEquals("$label closes the sheet", false, expanded)
        }
    }

    @Test fun mediaStorageShowsOneHonestNumberAndOneList() {
        newActivity()
        linkMaterialResources()
        val model = newModel()
        model.settingsWorkspaceName.value = "Media"
        model.status.value = Status.from(JSONObject()
            .put("blobBytes", 2_000_000_000L)
            .put("pinnedBytes", 1_500_000_000L)
            .put("cachedBytes", 5_000_000_000L))
        activity.setContent { SettingsScreen(model) }
        // One number on the page, and nothing else about storage. Decimal units, and the total is what is held.
        rule.onNodeWithText("8.5 GB · 0 items").assertIsDisplayed()
        // The one number opens the real Material3 sheet, the same surface the owner taps.
        rule.onNodeWithContentDescription("Storage").performScrollTo().performClick()
        fun shown(label: String) = sheet(label).performScrollTo().assertIsDisplayed()
        shown("8.5 GB")
        shown("used on this device")
        shown("0 items in your library")
        // No title is listed, so all 2.0 GB owned and 1.5 GB held are in the group that has no names.
        shown("0 titles · 0 B · biggest first")
        shown("Files PearTube can't name")
        shown("3.5 GB")
        shown("Make my library available")
        captureWindows("media-storage-sheet")
    }

    @Test fun storageDiagnosticsKeepsTheEngineTotalsAndFolders() {
        newActivity()
        val model = newModel()
        model.settingsWorkspaceName.value = "Support"
        model.settings.value = model.settings.value.copy(cacheMaxGb = 10)
        model.status.value = Status.from(JSONObject()
            .put("blobBytes", 2_000_000_000L)
            .put("pinnedBytes", 1_500_000_000L)
            .put("cachedBytes", 5_000_000_000L))
        model.storageBreakdown.value = StorageBreakdown(
            corestoreDiskBytes = 10_000_000_000L,
            storageSubdirs = listOf(
                StorageDirUsage("torrent-cache", 1_200_000_000L, 3),
                StorageDirUsage("staging", 25_000_000L, 2),
                StorageDirUsage("account-store", 42_000L, 1),
            ),
            androidDirs = listOf(StorageDirUsage("files", 800L, 1)),
        )
        activity.setContent { SettingsScreen(model) }
        fun shown(label: String) = rule.onNodeWithText(label, substring = true).performScrollTo().assertIsDisplayed()
        shown("5.0 GB")
        shown("Clears itself above 10 GB")
        val bar = rule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo))
        assertEquals(0.5f, bar.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current)
        capture("media-storage-totals")
        rule.onNodeWithText("DB 10.0 GB", substring = true).assertDoesNotExist()
        rule.onNodeWithText("Advanced").performScrollTo().performClick()
        shown("DB 10.0 GB")
        fun folder(name: String, size: String) = rule.onNode(hasText(name) and hasText(size))
            .performScrollTo().assertIsDisplayed()
        shown("STORAGE FOLDERS")
        folder("torrent-cache", "1.2 GB")
        folder("staging", "25.0 MB")
        folder("account-store", "42 KB")
        shown("APP DIRS")
        folder("files", "800 B")
        capture("media-storage-folders")
    }

    @Test @Config(qualifiers = "w320dp-h800dp-xhdpi")
    fun longFolderNamesLeaveRoomForTheFullSize() {
        newActivity()
        val model = newModel()
        model.settingsWorkspaceName.value = "Support"
        val storage = StorageDirUsage("sample-storage-folder-with-a-long-name", 123_000_000L, 2)
        val app = StorageDirUsage("sample-application-folder-with-a-long-name", 12_000_000_000L, 3)
        model.storageBreakdown.value = StorageBreakdown(storageSubdirs = listOf(storage), androidDirs = listOf(app))
        activity.setContent { SettingsScreen(model) }
        rule.onNodeWithText("Advanced").performScrollTo().performClick()
        for ((folder, size) in listOf(storage to "123.0 MB", app to "12.0 GB")) {
            rule.onNode(hasText(folder.name) and hasText(size)).performScrollTo().assertIsDisplayed()
            for (text in listOf(folder.name, size)) {
                val layouts = mutableListOf<TextLayoutResult>()
                rule.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed()
                    .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
                val layout = layouts.single()
                assertEquals("$text must stay on one line", 1, layout.lineCount)
                if (text == size) {
                    assertTrue("$size must not be truncated", !layout.isLineEllipsized(0))
                    assertTrue("$size must fit", layout.getLineLeft(0) >= 0 && layout.getLineRight(0) <= layout.size.width)
                }
            }
        }
        capture("media-storage-narrow")
    }

    @Test fun mediaStorageClampsNegativeBytesAndSaturatesTheSavedTotal() {
        newActivity()
        linkMaterialResources()
        val model = newModel()
        model.settingsWorkspaceName.value = "Media"
        val status = Status.from(JSONObject().put("blobBytes", -1L).put("pinnedBytes", 700L).put("cachedBytes", -1L))
        model.status.value = status
        activity.setContent { SettingsScreen(model) }
        rule.onNodeWithText("700 B · 0 items").assertIsDisplayed()
        model.status.value = status.copy(blobBytes = 800L, pinnedBytes = -1L)
        rule.onNodeWithText("800 B · 0 items").assertIsDisplayed()
        model.status.value = status.copy(blobBytes = Long.MAX_VALUE, pinnedBytes = 1L)
        rule.onNodeWithText("9223372036.9 GB · 0 items").assertIsDisplayed()
        // The real sheet clamps and saturates the same values.
        model.status.value = status
        rule.onNodeWithContentDescription("Storage").performScrollTo().performClick()
        sheet("0 titles · 0 B · biggest first").assertExists()
        sheet("Files PearTube can't name").assertExists()
    }

    @Test @Config(qualifiers = "w640dp-h360dp-xhdpi")
    fun onAShortWindowTheMoreSheetScrollsToEveryPlace() {
        // Four downloads under way, so the sheet is taller than a phone on its side. Their labels are test inputs.
        val jobs = List(4) { AcquireJob(jobId = "job-$it", title = "Download ${it + 1}", status = "downloading", bytes = 40, total = 100) }
        show { model -> model.acquireJobs.value = jobs }
        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        rule.waitForIdle()
        jobs.forEach { rule.onNodeWithText(it.title).assertExists() }
        for ((label, screen) in listOf("Settings" to "settings", "Sharing" to "sharing")) {
            if (!expanded) rule.onNodeWithTag(ContractIds.navMenu).performClick()
            rule.waitForIdle()
            rule.onNodeWithText(label).performScrollTo().assertIsDisplayed().assertHasClickAction().performClick()
            rule.waitForIdle()
            assertEquals("$label opens its screen", screen, opened.lastOrNull())
        }
    }

    private val moreCaption = "This phone's downloads. Other devices keep their own."

    @Test fun theMoreSheetSaysItsDownloadsAreThisPhonesEvenWhenEmpty() {
        assertTrue("the caption claims no copies", !AVAILABILITY_CLAIM.containsMatchIn(moreCaption))
        show()
        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        rule.waitForIdle()
        rule.onNodeWithText("Nothing downloading").assertIsDisplayed()
        rule.onNodeWithText(moreCaption).assertIsDisplayed()
    }

    @Test fun moreThanFourDownloadsShowFourAndARowThatOpensTheRest() {
        // Download labels are test inputs. Seven under way: four shown, three behind "3 more".
        val jobs = List(7) { AcquireJob(jobId = "job-$it", title = "Download ${it + 1}", status = "downloading", bytes = 40, total = 100) }
        show { model -> model.acquireJobs.value = jobs }
        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        rule.waitForIdle()
        rule.onNodeWithText(moreCaption).assertExists()
        jobs.take(4).forEach { rule.onNodeWithText(it.title).assertExists() }
        jobs.drop(4).forEach { rule.onNodeWithText(it.title).assertDoesNotExist() }
        rule.onNodeWithText("3 more").performScrollTo().assertIsDisplayed().assertHasClickAction().performClick()
        rule.waitForIdle()
        jobs.forEach { rule.onNodeWithText(it.title).assertExists() }
        rule.onAllNodes(hasText(" more", substring = true)).assertCountEquals(0)
    }

    @Test fun fiveDownloadsShowOneMoreAndFourShowNone() {
        val jobs = List(5) { AcquireJob(jobId = "job-$it", title = "Download ${it + 1}", status = "downloading", bytes = 40, total = 100) }
        show { model -> model.acquireJobs.value = jobs }
        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        rule.waitForIdle()
        rule.onNodeWithText("1 more").assertExists()
        rule.onNodeWithText("Download 5").assertDoesNotExist()
        rule.onNodeWithText("1 more").performScrollTo().performClick()
        rule.waitForIdle()
        rule.onNodeWithText("Download 5").assertExists()

        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        rule.waitForIdle()
        models.last().acquireJobs.value = jobs.take(4)
        rule.waitForIdle()
        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        rule.waitForIdle()
        jobs.take(4).forEach { rule.onNodeWithText(it.title).assertExists() }
        rule.onAllNodes(hasText(" more", substring = true)).assertCountEquals(0)
    }

    @Test fun aFinishedKeptCopyShowsItsRipeness() {
        // A test input: a whole copy on this phone whose swarm has not settled.
        val entry = Entry(key = "kept-1", id = "", title = "Clip 1", size = 100L, sha256 = "sha", local = true, streamUrl = "")
        show { model ->
            model.entries.value = listOf(entry)
            model.pinnedItems.value = listOf(PinnedItem(key = "kept-1", id = "", title = "Clip 1", size = 100, localBytes = 100, at = 1))
        }
        rule.onNodeWithTag(ContractIds.navMenu).performClick()
        rule.waitForIdle()
        rule.onNodeWithText("Clip 1").assertIsDisplayed()
        rule.onNode(hasContentDescription("On this phone.")).assertIsDisplayed()
        rule.onNodeWithText("Here", useUnmergedTree = true).assertExists()
    }

    @Test @Config(qualifiers = "w320dp-h800dp-xhdpi")
    fun storageActionsKeepTheirLabelsOnOneLine() {
        newActivity()
        val model = newModel()
        model.settingsWorkspaceName.value = "Support"
        model.storageBreakdown.value = StorageBreakdown()
        activity.setContent { SettingsScreen(model) }
        rule.onNodeWithText("Copy JSON").assertDoesNotExist()
        rule.onNodeWithText("Advanced").performScrollTo().performClick()
        rule.onNodeWithText("Copy JSON").performScrollTo()
        capture("storage-actions")
        val labels = listOfNotNull("Inspect Storage".takeIf { model.supportsStorageBreakdown }, "Clear Cache", "Copy JSON")
        for (label in labels) {
            val layouts = mutableListOf<TextLayoutResult>()
            rule.onNodeWithText(label).assertIsDisplayed()
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            val layout = layouts.single()
            assertEquals("$label must not wrap", 1, layout.lineCount)
            assertTrue("$label must not be truncated", !layout.isLineEllipsized(0))
        }
    }

    @Test fun aRestartOpensTheSavedRoomAndOldRoomsMoveToTheirNewHome() {
        newActivity()
        val prefs = File(activity.filesDir, "ui-prefs.json")
        prefs.writeText(JSONObject().put("room", "Listen").toString())
        assertEquals("a saved Listen room opens Music", "Music", restart().currentRoom.value.name)
        models.forEach(::release)
        models.clear()
        prefs.writeText(JSONObject().put("room", "Discover").toString())
        assertEquals("a saved Discover room opens Watch", "Watch", restart().currentRoom.value.name)

        val creators = Room.entries.firstOrNull { it.name == "Creators" }
        assertNotNull("there is a Creators room", creators)
        // SDK 29 exposes the new JSON before finishWrite removes the backup. Until then,
        // AtomicFile.openRead() would restore the previous room.
        val backup = File(prefs.path + ".bak")
        fun committed() = runCatching { JSONObject(prefs.readText()).optString("room") }.getOrNull() == "Creators" &&
            !backup.exists()
        restart().selectRoom(creators!!)
        val deadline = System.nanoTime() + 5_000_000_000L
        while (!committed() && System.nanoTime() < deadline) Thread.sleep(20)
        assertTrue("Creators must be committed before restart", committed())
        assertEquals("the room survives a restart", "Creators", restart().currentRoom.value.name)
    }

    /**
     * A capture may claim where a copy is (copies, only copy, on this phone) only for a fixture entry it shows
     * whose values are all settled. A claim with no entry behind it, or with a pending one, fails the capture.
     */
    private fun assertClaimsSettled(capture: String) {
        val shown = rule.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Text), useUnmergedTree = true)
            .fetchSemanticsNodes()
            .flatMap { node -> node.config[SemanticsProperties.Text].map { it.text } }
        for (claim in shown.filter { AVAILABILITY_CLAIM.containsMatchIn(it) }) {
            val behind = fixture.filter { it.has("claim") && it.text("claim") == claim && it.has("title") && it.text("title") in shown }
            assertTrue("$capture shows \"$claim\" with no fixture entry behind it", behind.isNotEmpty())
            for (entry in behind) for ((name, value) in entry.values) {
                assertEquals(
                    "$capture shows \"$claim\" for ${entry.text("title")}, whose $name is not settled",
                    "settled",
                    value.optString("state"),
                )
            }
        }
    }


    private class FixtureEntry(val kind: String, val values: Map<String, JSONObject>) {
        fun has(name: String) = values[name]?.isNull("value") == false
        fun text(name: String): String = values.getValue(name).getString("value")
        fun long(name: String): Long = values.getValue(name).getLong("value")
    }

    /** [FIXTURE], checked on load: every value says where and when it was measured, and nothing private is in it. */
    private val fixture: List<FixtureEntry> by lazy {
        for (private in listOf(Regex("""\b\d{1,3}(\.\d{1,3}){3}\b"""), Regex("/Users/|/home/"), Regex("""\b[0-9a-f]{32,}\b"""))) {
            assertTrue("the fixture holds no address, home path or key ($private)", !private.containsMatchIn(FIXTURE))
        }
        val entries = JSONObject(FIXTURE).getJSONArray("entries")
        List(entries.length()) { i ->
            val entry = entries.getJSONObject(i)
            FixtureEntry(
                kind = entry.getString("kind"),
                values = entry.keys().asSequence().filter { it != "kind" }.associateWith { entry.getJSONObject(it) },
            )
        }.onEach { entry ->
            for ((name, value) in entry.values) {
                assertTrue("${entry.kind}.$name says where it came from", value.optString("source").isNotBlank())
                assertTrue("${entry.kind}.$name has a UTC time", value.optString("measuredAt").endsWith("Z"))
                Instant.parse(value.optString("measuredAt"))
                assertTrue("${entry.kind}.$name has a known state", value.optString("state") in STATES)
                assertEquals(
                    "${entry.kind}.$name has a value exactly when it was measured",
                    value.optString("state") != "spec-omitted",
                    !value.isNull("value"),
                )
            }
        }
    }

    private companion object {
        /**
         * Real titles and measured values, read over HTTP from the PearTube relay. Kept in this file so the test
         * reads the same values wherever it runs.
         */
        val FIXTURE = """
{
  "about": "Real titles and measured values for RoomsCaptureTest, read over HTTP from the PearTube relay. Every value says where it came from, when it was measured (UTC) and its state: settled (measured and final), pending (not final yet) or spec-omitted (not measured, so the capture does not show it). A capture may show an availability claim (copies, only copy, on this phone) only for an entry whose values are all settled.",
  "entries": [
    {
      "kind": "playing",
      "title": {
        "value": "Lying From You",
        "source": "GET /v1/entries: the clip titled \"Lying From You - Linkin Park (Meteora)\", the text before \" - \"",
        "measuredAt": "2026-12-19T00:29:33Z",
        "state": "settled"
      },
      "artist": {
        "value": "Linkin Park",
        "source": "GET /v1/entries: the same clip title, the text between \" - \" and \" (\"",
        "measuredAt": "2026-12-19T00:29:33Z",
        "state": "settled"
      },
      "album": {
        "value": "Meteora",
        "source": "GET /v1/entries: the same clip title, the text in parentheses",
        "measuredAt": "2026-12-19T00:29:33Z",
        "state": "settled"
      },
      "durationMs": {
        "value": null,
        "source": "GET /v1/entries reports no duration for this clip, so the folded bar shows no progress",
        "measuredAt": "2026-12-19T00:29:33Z",
        "state": "spec-omitted"
      }
    },
    {
      "kind": "job",
      "title": {
        "value": null,
        "source": "not included: this capture shows the sheet with an empty download list",
        "measuredAt": "2026-12-19T00:29:33Z",
        "state": "spec-omitted"
      }
    },
    {
      "kind": "pin",
      "title": {
        "value": null,
        "source": "copies kept on this phone come from the phone's own engine, not from the relay over HTTP, so none was measured",
        "measuredAt": "2026-12-19T00:29:33Z",
        "state": "spec-omitted"
      }
    }
  ]
}
        """.trimIndent()
        val STATES = setOf("settled", "pending", "spec-omitted")
        val AVAILABILITY_CLAIM = Regex("copies|only copy|on this phone", RegexOption.IGNORE_CASE)
    }
}
