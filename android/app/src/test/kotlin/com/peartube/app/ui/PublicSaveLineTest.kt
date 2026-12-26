package com.peartube.app.ui

import android.app.Application
import android.content.res.Configuration
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.text.TextLayoutResult
import com.peartube.app.AddSheetState
import com.peartube.app.AppModel
import com.peartube.app.AutoAcquireBanner
import com.peartube.app.DetectedMediaKind
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalSearchResult
import com.peartube.app.ExternalSearchState
import com.peartube.app.ExternalSourcesTarget
import com.peartube.app.IdentifyResult
import com.peartube.app.ShadowLanTvDiscovery
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SmartAcquirePlan
import com.peartube.app.SoulseekAlbumCandidate
import com.peartube.app.SoulseekSearchState
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29], application = Application::class, qualifiers = "w320dp-h640dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, ShadowLanTvDiscovery::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.LanTvCastClient"],
)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PublicSaveLineTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity
    private lateinit var model: AppModel
    private val line = "Saves are public. People who follow your channel can see them, and others may find them in search."
    private val list = hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)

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

    @Test fun soulseekResultsSayOnceThatSavesArePublic() {
        model.soulseekSearch.value = SoulseekSearchState(query = "garden")
        activity.setContent { SoulseekBrowserScreen(model, initialQuery = "", onBack = {}) }
        rule.waitForIdle()
        rule.onNode(list).performScrollToNode(hasText("No Soulseek peers returned folders", substring = true))
        rule.onAllNodesWithText(line).assertCountEquals(0)

        model.soulseekSearch.value = SoulseekSearchState(
            query = "garden",
            candidates = listOf("one", "two").map { SoulseekAlbumCandidate(peer = "peer-$it", folder = "Garden $it", files = listOf("$it.flac")) },
        )
        rule.waitForIdle()
        rule.onNode(list).performScrollToNode(hasText(line))
        rule.onAllNodesWithText(line).assertCountEquals(1)
        rule.onNodeWithText(line).assertIsDisplayed()
    }

    @Test fun theLinkShareBannerSaysPublic() {
        model.onboardingCompleted.value = true
        model.autoAcquireBanner.value = AutoAcquireBanner(
            jobId = "job",
            url = "https://example.org/clip",
            info = IdentifyResult(title = "Garden clip", id = "clip"),
            plan = SmartAcquirePlan(DetectedMediaKind.Video, "Garden clip", artist = "", album = "", audioOnly = false, reason = ""),
        )
        val player = PlayerHost(activity)
        try {
            activity.setContent { App(model, player) }
            rule.waitForIdle()
            rule.onNodeWithText("Saving as Video · public", substring = true).assertIsDisplayed()
        } finally {
            player.destroy()
        }
    }

    @Test fun theSourcesSheetSaysSoOnlyWhenAReleaseCanBeSaved() {
        val target = ExternalSourcesTarget(id = "film", title = "Garden film")
        model.externalSearchState.value = ExternalSearchState(target = target, result = ExternalSearchResult())
        activity.setContent { ExternalSourcesSheet(model) }
        rule.waitForIdle()
        rule.onAllNodesWithText("No playable editions found").assertCountEquals(1)
        rule.onAllNodesWithText(line).assertCountEquals(0)

        model.externalSearchState.value = ExternalSearchState(
            target = target,
            result = ExternalSearchResult(candidates = listOf("one", "two").map { ExternalCandidate(id = it, title = "Garden $it 1080p") }),
        )
        rule.waitForIdle()
        rule.onAllNodesWithText(line).assertCountEquals(1)
        rule.onNodeWithText(line).performScrollTo().assertIsDisplayed()
    }

    @Test fun theAddSheetSaysSoAtALargeFontWithoutCuttingTheText() {
        // The sheet opens its own window, which reads the font size from the system configuration.
        @Suppress("DEPRECATION")
        activity.resources.updateConfiguration(
            Configuration(activity.resources.configuration).apply { fontScale = 2f },
            activity.resources.displayMetrics,
        )
        activity.setContent { AddToLibrarySheet(model, onClose = {}, onOpenSettings = {}) }
        rule.waitForIdle()
        rule.onAllNodesWithText(line).assertCountEquals(0)

        model.addSheet.value = AddSheetState(
            rawInput = "https://example.org/clip",
            identified = IdentifyResult(title = "Garden clip", id = "clip"),
            titleInput = "Garden clip",
        )
        rule.waitForIdle()
        rule.onAllNodesWithText(line).assertCountEquals(1)
        val node = rule.onNodeWithText(line).performScrollTo().assertIsDisplayed().fetchSemanticsNode()
        val layouts = mutableListOf<TextLayoutResult>()
        rule.runOnIdle { node.config[SemanticsActions.GetTextLayoutResult].action!!(layouts) }
        val layout = layouts.single()
        assertEquals("the large font must reach the sheet", 2f, layout.layoutInput.density.fontScale)
        assertTrue("the text must wrap", layout.lineCount > 1)
        assertFalse("the text must not be cut", layout.hasVisualOverflow)
    }
}
