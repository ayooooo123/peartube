package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Status
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvOlderFilesRowTest {
    @get:Rule
    val rule = createEmptyComposeRule()

    @Test
    fun accountScreenNamesOlderFilesOnlyWhileTheyAreOnDisk() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val model = TvModel(context, ReceiverWorker(context))
        report(model, olderFilesBytes = 3L shl 30)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            val activity = controller.setup().get()
            activity.setContent { TvAccountScreen(model) }
            val storage = "Apply Network & Storage Settings"
            rule.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(storage))
            rule.onNodeWithText("Older PearTube files, kept safe · 3.0 GB").performScrollTo().assertIsDisplayed()
            rule.onNodeWithText("From an earlier version. PearTube does not delete them.").performScrollTo().assertIsDisplayed()
            capture(activity)

            report(model, olderFilesBytes = 0L)
            rule.onNodeWithText(storage).assertExists()
            rule.onNodeWithText("Older PearTube files", substring = true).assertDoesNotExist()
        } finally {
            controller.destroy()
        }
    }

    /** The engine's status, as the TV reads it from the worklet. */
    @Suppress("UNCHECKED_CAST")
    private fun report(model: TvModel, olderFilesBytes: Long) {
        val status = TvModel::class.java.getDeclaredField("_status").apply { isAccessible = true }.get(model)
        (status as MutableStateFlow<Status?>).value = Status.from(JSONObject().put("olderFilesBytes", olderFilesBytes))
    }

    private fun capture(activity: ComponentActivity) {
        val view = activity.window.decorView
        val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap).apply { drawColor(android.graphics.Color.BLACK) })
        val out = File("build/captures/tv-older-files.png").apply { parentFile?.mkdirs() }
        out.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
