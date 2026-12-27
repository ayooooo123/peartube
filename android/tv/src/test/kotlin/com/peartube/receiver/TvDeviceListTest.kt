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

// Every device on a channel is equal, so the TV names no role. Old channels can hold `mod` and `writer` records of
// other people, which the list marks.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvDeviceListTest {

    @get:Rule
    val rule = createEmptyComposeRule()

    @Test
    fun theDeviceListNamesNoRoleAndMarksLimitedRecords() {
        val channel = "b".repeat(64)
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        // A saved channel makes the TV start as a linked TV, past the first-run screens.
        Settings(tracker = channel).save(File(ctx.noBackupFilesDir, "cast"))
        val model = TvModel(ctx, ReceiverWorker(ctx))
        val identity = TvModel::class.java.getDeclaredField("_identity").apply { isAccessible = true }.get(model)
        @Suppress("UNCHECKED_CAST")
        (identity as MutableStateFlow<IdentityInfo?>).value = IdentityInfo(
            channel = channel,
            role = "owner",
            writers = listOf(
                WriterInfo(key = "a".repeat(64), role = "owner", alias = "Test TV", selfDevice = true),
                WriterInfo(key = channel, role = "owner", alias = "Test Mac"),
                WriterInfo(key = "c".repeat(64), role = "mod", alias = "Test friend"),
                WriterInfo(key = "d".repeat(64), role = "writer", alias = "Test guest"),
            ),
        )
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.setup().get().setContent { TvAccountScreen(model = model) }
            rule.waitForIdle()
            rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Test Mac"))

            rule.onAllNodesWithText("Owner", substring = true, ignoreCase = true).assertCountEquals(0)
            rule.onNodeWithText("Test TV").assertExists()
            rule.onAllNodesWithText("This device").assertCountEquals(1)
            rule.onAllNodesWithText("Limited access").assertCountEquals(2)
            rule.onAllNodesWithText("Remove").assertCountEquals(3)
        } finally {
            // Also after a failed assertion.
            controller.destroy()
        }
    }
}
