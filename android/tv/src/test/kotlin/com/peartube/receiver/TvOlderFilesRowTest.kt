package com.peartube.receiver

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import java.io.File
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

    private var bytes by mutableLongStateOf(3L shl 30)

    @Test
    fun theRowShowsOnlyWhileOlderFilesAreOnDisk() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent { Box(Modifier.fillMaxSize().padding(40.dp)) { TvOlderFilesRow(bytes) } }
        rule.onNodeWithText("Older PearTube files, kept safe · 3.0 GB").assertIsDisplayed()
        rule.onNodeWithText("From an earlier version. PearTube does not delete them.").assertIsDisplayed()
        capture(activity)
        bytes = 0L
        rule.onNodeWithText("Older PearTube files", substring = true).assertDoesNotExist()
    }

    private fun capture(activity: ComponentActivity) {
        val view = activity.window.decorView
        val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap).apply { drawColor(android.graphics.Color.BLACK) })
        val out = File("build/captures/tv-older-files.png").apply { parentFile?.mkdirs() }
        out.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
