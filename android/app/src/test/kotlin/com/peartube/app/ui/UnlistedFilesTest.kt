package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.peartube.app.AppModel
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import kotlin.coroutines.Continuation

private val KEY = "a".repeat(64)

/** Stands in for the engine: it reports its totals and three files that no loaded channel lists. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowUnlistedFilesEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? = when (method) {
        "storageBreakdown" -> JSONObject().put("summary", JSONObject().put("corestoreDiskBytes", 10_000_000_000L))
        "unlistedFiles" -> JSONArray()
            .put(file(null, 1_700_000_000L, 1_700_000_000L, 1_797_000_000_000L, "peartube://watch/$KEY:0:3:0:17?id=x"))
            .put(file("Harbour Light", 900_000_000L, 300_000_000L, 0L, "peartube://watch/$KEY:3:3:0:9?id=y"))
            .put(file(null, 50_000_000L, 50_000_000L, 0L, null))
        else -> throw WorkerException("not in this test: $method")
    }

    private fun file(title: String?, size: Long, localBytes: Long, lastUsedAt: Long, link: String?) = JSONObject()
        .put("title", title ?: JSONObject.NULL).put("size", size).put("localBytes", localBytes)
        .put("lastUsedAt", lastUsedAt).put("link", link ?: JSONObject.NULL)
}

/** Inspect Storage shows what each unlisted file is. Saves the screen as a PNG under build/rooms/. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h600dp-xhdpi",
    shadows = [ShadowUnlistedFilesEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class UnlistedFilesTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var model: AppModel

    // As RoomsCaptureTest: onCleared only unregisters the receiver.
    @After fun release() {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
    }

    @Test fun inspectStorageShowsEachUnlistedFileWithPlayAndKeepsItsLinkOutOfTheReport() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
        model = AppModel(activity.application)
        model.settingsWorkspaceName.value = "Support"
        activity.setContent { SettingsScreen(model) }
        rule.onNodeWithText("Advanced").performScrollTo().performClick()
        rule.onNodeWithText("Inspect Storage").performScrollTo().performClick()
        rule.waitUntil(10_000) { model.storageBreakdown.value != null }

        fun shown(label: String) = rule.onNodeWithText(label, substring = true).performScrollTo().assertIsDisplayed()
        shown("Unknown file")
        shown("1.7 GB · last used Dec")
        shown("Harbour Light")
        shown("300.0 MB of 900.0 MB")
        shown("Private file")
        rule.onNode(hasContentDescription("Play Unknown file, 1.7 GB")).assertExists()
        rule.onNode(hasContentDescription("Play Private file", substring = true)).assertDoesNotExist()
        assertFalse("the report that Copy shares has no file key", KEY in model.storageBreakdown.value!!.rawJson)

        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/rooms").apply { mkdirs() }.resolve("media-storage-unlisted.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}
