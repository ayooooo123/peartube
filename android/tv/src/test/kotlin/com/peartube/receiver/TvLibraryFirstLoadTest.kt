package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Settings
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

// The library tab of a linked TV, rendered through the app's root screen before the engine has answered one library
// search. No list has arrived, so the screen must not say that the library is empty. It says that PearTube starts.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvLibraryFirstLoadTest {

    @get:Rule
    val rule = createEmptyComposeRule()

    @Test
    fun libraryTabDoesNotSayEmptyBeforeTheFirstListArrives() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        // A saved channel makes the TV start as a linked TV, past the first-run screens.
        Settings(tracker = "a".repeat(64)).save(File(ctx.noBackupFilesDir, "cast"))
        val model = TvModel(ctx, ReceiverWorker(ctx))
        model.selectTab(TvTab.Library)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.setup().get().setContent { TvRootScreen(model = model) }
            rule.waitForIdle()

            rule.onNodeWithText("Movies (0)").assertExists()
            rule.onNodeWithText("No movies in your library yet").assertDoesNotExist()
            rule.onNodeWithText("Starting").assertExists()

            // The engine answers. Its library list is still on the way.
            @Suppress("UNCHECKED_CAST")
            val apiUrl = TvModel::class.java.getDeclaredField("_apiUrl").apply { isAccessible = true }
                .get(model) as MutableStateFlow<String?>
            rule.runOnIdle { apiUrl.value = "http://127.0.0.1:1" }
            rule.onNodeWithText("Starting").assertDoesNotExist()
            rule.onNodeWithText("No movies in your library yet").assertDoesNotExist()
            rule.onNodeWithText("Loading your library…").assertExists()
        } finally {
            // Also after a failed assertion.
            controller.destroy()
        }
    }
}
