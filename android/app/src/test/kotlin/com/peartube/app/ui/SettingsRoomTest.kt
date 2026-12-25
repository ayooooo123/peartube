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
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import com.peartube.app.AppModel
import com.peartube.app.ExternalIndexerConfig
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.IdentityInfo
import com.peartube.app.PendingCast
import com.peartube.app.ShadowLanTvDiscovery
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.WriterInfo
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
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

@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, ShadowLanTvDiscovery::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.LanTvCastClient"],
)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SettingsRoomTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity
    private lateinit var model: AppModel

    @Before fun start() {
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
        // Use the linked Material resources without packaging the worklet assets, as in MusicRoomTest.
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

    @Test fun sourcesOpenFirstAndKeepDeviceLinkingInReach() {
        activity.setContent { SettingsScreen(model) }
        capture("15-settings")
        for (section in listOf("Playback", "Storage", "Sources", "Sharing", "Relays")) {
            rule.onNodeWithText(section).assertIsDisplayed().assertHasClickAction()
        }
        tap("Add a source")
        rule.onNodeWithText("Link to a source").assertIsDisplayed()
        capture("f-source-form")
        // Never replace a list we could not load, even if the draft looks valid.
        val link = "https://example.org/manifest.json"
        rule.onNode(hasSetTextAction()).performTextInput(link)
        rule.onNodeWithText("Add").assertIsNotEnabled()
        model.externalConfig.value = ExternalStreamingConfig()
        rule.onNodeWithText("Add").assertIsEnabled()
        model.externalConfig.value = ExternalStreamingConfig(indexers = listOf(ExternalIndexerConfig(type = "stremio", url = link)))
        rule.onNodeWithText("Add").assertIsNotEnabled()
        tap("Sharing")
        tap("Link a device")
        assertTrue(model.showAddDeviceSheet.value)
        rule.onNodeWithText("Link to a source").assertExists()
    }

    @Test @Config(qualifiers = "w320dp-h640dp-xhdpi")
    fun theSmallScreenKeepsProvidersAccountPrivacyCacheAndPlaybackControls() {
        activity.setContent { SettingsScreen(model) }
        tap("Manage sources")
        for (label in listOf("Channel Keys", "Soulseek Network", "01 · Debrid", "02 · Indexers", "04 · Playback Ranking")) show(label)
        tap("Sources")
        tap("Sharing")
        for (label in listOf("Link a TV", "Join Device", "Protect with Biometrics / PIN", "Shared links", "Podcasts & long talks")) show(label)
        tap("Sharing")
        tap("Playback")
        show("01 · Bottom Bar Lab")
        show("SoundFont 2 Bank")
        tap("Playback")
        tap("Storage")
        show("Clear Cache")
        tap("Storage")
        tap("Relays")
        for (label in listOf("01 · Routing & Privacy", "P2P Metadata Sources", "Blind Relays & Bootstrap", "Full Relay Mode")) show(label)
        tap("Relays")
        tap("About & support")
        show("About this build")
        show("Share diagnostics")
    }

    // Two owners besides this phone, so only the creator's own rule can take its button away.
    @Test fun aLinkedDeviceCanBeRemovedAndTheDeviceThatMadeTheChannelCannot() {
        val creator = "a".repeat(64)
        model.identity.value = IdentityInfo(
            channel = creator, role = "owner",
            writers = listOf(
                WriterInfo(key = creator, role = "owner", alias = "Test Mac"),
                WriterInfo(key = "b".repeat(64), role = "owner", alias = "Test phone", selfDevice = true),
                WriterInfo(key = "c".repeat(64), role = "owner", alias = "Test TV"),
            ),
        )
        activity.setContent { SettingsScreen(model) }
        tap("Sharing")
        show("Test Mac")
        rule.onAllNodesWithText("Remove").assertCountEquals(1)
        show(
            "This device made the channel and cannot be removed yet. If you no longer have it, the only sure way to " +
                "keep new videos away from it is a new channel.",
        )
        show(
            "This removes the device from your list. It does not lock the device out: if someone else has it, they " +
                "may still get back in and open your private videos.",
        )
    }

    @Test fun theCastPickerLeadsToDiscoveryAndPairingWithoutDroppingThePendingItem() {
        val pending = PendingCast(entryKey = "", title = "", startPositionMs = 0)
        model.pendingCast.value = pending
        model.showTvsDialog.value = true
        activity.setContent {
            Box(Modifier.fillMaxSize().background(Bg)) { TvsDialog(model) }
        }
        capture("17-cast")
        rule.onNodeWithText("This phone").assertIsDisplayed().assertHasClickAction()
        rule.onNodeWithText("Find a TV").assertIsDisplayed().performClick()
        val list = rule.onNode(hasScrollToIndexAction())
        for (label in listOf("Chromecast & Google Cast", "PearTube TVs", "Scan TV QR code")) {
            list.performScrollToNode(hasText(label, substring = true, ignoreCase = true))
        }
        assertEquals(pending, model.pendingCast.value)
        list.performScrollToNode(hasText("This phone"))
        rule.onNodeWithText("This phone").performClick()
        assertEquals(false, model.showTvsDialog.value)
        assertEquals(null, model.pendingCast.value)
    }

    @Test fun emptyCastEntryDoesNotOfferToPlayANonexistentItem() {
        activity.setContent { TvsDialog(model) }
        rule.onNodeWithText("Find a TV").assertIsDisplayed().assertHasClickAction()
        rule.onNodeWithText("This phone").assertDoesNotExist()
        model.chromecastStatus.value = model.chromecastStatus.value.copy(active = true)
        rule.onNodeWithText("Stop").assertIsDisplayed()
        rule.onNodeWithContentDescription("Play").assertIsDisplayed()
        rule.onNodeWithText("Find a TV").assertDoesNotExist()
    }

    @Test fun addALinkKeepsQrIdentificationAndDiscardConfirmation() {
        activity.setContent {
            Box(Modifier.fillMaxSize().background(Bg)) {
                AddToLibrarySheet(model, onClose = { model.closeAddSheet() }, onOpenSettings = { model.pushScreen(com.peartube.app.Screen.Settings) })
            }
        }
        capture("19-add-link")
        rule.onNodeWithText("Add a link", ignoreCase = true).assertIsDisplayed()
        rule.onNodeWithText("Add").assertIsNotEnabled()
        rule.onNodeWithText("Scan QR").assertIsDisplayed().assertHasClickAction()
        rule.onNodeWithText("Channel settings").assertHasClickAction()
        val url = "https://example.org/clip"
        rule.onNode(hasSetTextAction()).performTextInput(url)
        rule.onNodeWithText("Identify").assertHasClickAction()
        rule.onNodeWithContentDescription("Close").performClick()
        rule.onNodeWithText("Keep editing").performClick()
        assertEquals(url, model.addSheet.value.rawInput)
        rule.onNodeWithContentDescription("Close").performClick()
        rule.onNodeWithText("Discard").performClick()
        assertEquals("", model.addSheet.value.rawInput)
    }

    private fun show(label: String) = rule.onNodeWithText(label, ignoreCase = true).performScrollTo().assertIsDisplayed()
    private fun tap(label: String) = show(label).performClick()

    private fun capture(name: String) {
        rule.waitForIdle()
        val root = activity.window.decorView
        val image = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle {
            val canvas = Canvas(image)
            WindowInspector.getGlobalWindowViews().filter { it.isShown }.forEach { it.draw(canvas) }
        }
        val dir = File("build/settings-room").apply { mkdirs() }
        dir.resolve("$name.png").outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
        image.recycle()
        dir.resolve("$name.txt").writeText("$name: Robolectric, empty local state. No engine, media metadata, receiver names, codes, account data or measured counts.\n")
    }
}
