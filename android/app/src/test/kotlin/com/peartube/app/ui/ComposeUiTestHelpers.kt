package com.peartube.app.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import android.view.inspector.WindowInspector
import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.performScrollToNode
import com.peartube.app.AppModel
import com.peartube.app.releaseAppModelQuick
import org.json.JSONObject
import org.robolectric.Shadows.shadowOf
import java.io.File

internal val TAB_ROLE_MATCHER: SemanticsMatcher =
    SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)

internal fun barTabMatcher(label: String): SemanticsMatcher =
    TAB_ROLE_MATCHER and hasContentDescription(label)

internal fun seedOnboardingCompleted(activity: ComponentActivity) {
    File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
}

internal fun ComposeTestRule.nodeExists(matcher: SemanticsMatcher): Boolean =
    onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()

internal fun ComposeTestRule.revealNode(target: SemanticsMatcher): Boolean {
    if (nodeExists(target)) return true
    val containers = onAllNodes(hasScrollAction())
    for (i in containers.fetchSemanticsNodes().indices) {
        if (nodeExists(target)) break
        runCatching { containers[i].performScrollToNode(target) }
    }
    waitForIdle()
    return nodeExists(target)
}

internal fun ComposeTestRule.captureWindowPng(
    view: View,
    dir: String,
    fileName: String,
    recycle: Boolean = true,
): Bitmap {
    waitForIdle()
    val image = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
    runOnIdle { view.draw(Canvas(image)) }
    File(dir).apply { mkdirs() }.resolve(fileName).outputStream().use {
        image.compress(Bitmap.CompressFormat.PNG, 100, it)
    }
    if (recycle) image.recycle()
    return image
}

internal fun ComposeTestRule.captureGlobalWindowsPng(dir: String, fileName: String) {
    waitForIdle()
    val image = runOnIdle {
        val windows = WindowInspector.getGlobalWindowViews().filter { it.isShown }
        val base = windows.first()
        Bitmap.createBitmap(base.width, base.height, Bitmap.Config.ARGB_8888).also { bitmap ->
            val canvas = Canvas(bitmap)
            windows.forEach { it.draw(canvas) }
        }
    }
    File(dir).apply { mkdirs() }.resolve(fileName).outputStream().use {
        image.compress(Bitmap.CompressFormat.PNG, 100, it)
    }
    image.recycle()
}

internal fun releaseUiModel(
    model: AppModel,
    rule: ComposeTestRule? = null,
    pumpMainLooper: Boolean = false,
) {
    releaseAppModelQuick(model) { modelJob ->
        rule?.waitUntil {
            if (pumpMainLooper && !modelJob.isCompleted) shadowOf(Looper.getMainLooper()).idle()
            modelJob.isCompleted
        }
    }
}
