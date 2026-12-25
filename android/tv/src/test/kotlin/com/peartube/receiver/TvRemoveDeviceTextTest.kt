package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.IdentityInfo
import com.peartube.app.Settings
import com.peartube.app.WriterInfo
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

// The device list of a linked TV: what a removal does stands there before the press, and the device that made the
// channel has no Remove button.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvRemoveDeviceTextTest {

    @get:Rule
    val rule = createEmptyComposeRule()

    @Test
    fun aLinkedDeviceCanBeRemovedAndTheDeviceThatMadeTheChannelCannot() {
        val creator = "a".repeat(64)
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        // A saved channel makes the TV start as a linked TV, past the first-run screens.
        Settings(tracker = creator).save(File(ctx.noBackupFilesDir, "cast"))
        val model = TvModel(ctx, ReceiverWorker(ctx))
        val identity = TvModel::class.java.getDeclaredField("_identity").apply { isAccessible = true }.get(model)
        @Suppress("UNCHECKED_CAST")
        (identity as MutableStateFlow<IdentityInfo?>).value = IdentityInfo(
            channel = creator,
            role = "owner",
            writers = listOf(
                WriterInfo(key = creator, role = "owner", alias = "Test Mac"),
                WriterInfo(key = "b".repeat(64), role = "owner", alias = "Test TV", selfDevice = true),
                WriterInfo(key = "c".repeat(64), role = "owner", alias = "Test phone"),
            ),
        )
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.setup().get().setContent { TvAccountScreen(model = model) }
            rule.waitForIdle()
            rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Test Mac"))

            rule.onAllNodesWithText("Remove").assertCountEquals(1)
            rule.onNodeWithText(
                "This device made the channel and cannot be removed yet. If you no longer have it, the only sure " +
                    "way to keep new videos away from it is a new channel.",
            ).assertExists()
            rule.onNodeWithText(
                "This removes the device from your list. It does not lock the device out: if someone else has it, " +
                    "they may still get back in and open your private videos.",
            ).assertExists()
        } finally {
            // Also after a failed assertion.
            controller.destroy()
        }
    }
}
