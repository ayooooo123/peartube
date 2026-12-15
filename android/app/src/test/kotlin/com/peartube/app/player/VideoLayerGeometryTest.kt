package com.peartube.app.player

import android.app.Application
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.math.abs

/**
 * The display hardware takes a 4:2:0 video layer (10-bit HDR video among them) only at even
 * positions and sizes; at odd ones the video falls back to GPU composition, which dims HDR. And
 * a subtitle surface with no subtitles is still one more layer over the video.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class VideoLayerGeometryTest {
    private lateinit var activity: ComponentActivity
    private lateinit var host: PlayerHost

    @Before fun setUp() {
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        host = PlayerHost(activity)
        host.open()
        shadowOf(Looper.getMainLooper()).idle()
    }

    private val content get() = activity.findViewById<ViewGroup>(android.R.id.content)
    private val root get() = content.getChildAt(0) as FrameLayout
    private val video get() = root.getChildAt(0)
    private val subtitles get() = root.getChildAt(1)

    private fun windowOrigin(view: View) = IntArray(2).also { view.getLocationInWindow(it) }

    @Test fun videoLayerTakesEvenPositionsAndSizesAndCoversTheSlot() {
        val origin = windowOrigin(content)
        val slots = listOf(
            intArrayOf(0, origin[1] + 1, 2401, 1081),
            intArrayOf(3, origin[1] + 37, 1079, 607),
            intArrayOf(57, origin[1] + 213, 965, 543),
            intArrayOf(1, origin[1] + 3, 1081, 2399),
        )
        val aspects = listOf(16f / 9f, 2.39f, 4f / 3f, 1.85f, 9f / 16f)
        for (slot in slots) for (aspect in aspects) {
            val (left, top, width, height) = slot.toList()
            host.fit(aspect)
            host.place(left, top, width, height)
            shadowOf(Looper.getMainLooper()).idle()
            val case = "slot ${slot.toList()} aspect $aspect"

            val rootLeft = origin[0] + root.translationX.toInt()
            val rootTop = origin[1] + root.translationY.toInt()
            val rootParams = root.layoutParams
            assertEquals("$case: slot left even", 0, rootLeft and 1)
            assertEquals("$case: slot top even", 0, rootTop and 1)
            assertEquals("$case: slot width even", 0, rootParams.width and 1)
            assertEquals("$case: slot height even", 0, rootParams.height and 1)
            assertTrue("$case: slot covers the asked rect", rootLeft <= left && rootTop <= top)
            assertTrue(
                "$case: slot covers the asked rect",
                rootLeft + rootParams.width >= left + width && rootTop + rootParams.height >= top + height,
            )

            val params = video.layoutParams as FrameLayout.LayoutParams
            assertEquals("$case: video width even", 0, params.width and 1)
            assertEquals("$case: video height even", 0, params.height and 1)
            assertEquals("$case: video left even", 0, params.leftMargin and 1)
            assertEquals("$case: video top even", 0, params.topMargin and 1)
            val shown = params.width.toFloat() / params.height
            assertTrue("$case: picture keeps its shape, got $shown", abs(shown / aspect - 1f) < 0.01f)
            // The picture fits the slot on one axis at least, as before.
            val fitsWidth = abs(params.width - rootParams.width) <= 4 && params.height <= rootParams.height + 4
            val fitsHeight = abs(params.height - rootParams.height) <= 4 && params.width <= rootParams.width + 4
            assertTrue("$case: picture fills the slot, got ${params.width}x${params.height}", fitsWidth || fitsHeight)
        }
    }

    // Loaded by name: CI proof runs this file against the base revision, where only an assertion failure proves the bug.
    private fun showSubtitles(shown: Boolean) {
        val method = runCatching { PlayerHost::class.java.getMethod("showSubtitles", Boolean::class.java) }.getOrNull()
        assertNotNull("the player shows the subtitle surface only with subtitles", method)
        method!!.invoke(host, shown)
        shadowOf(Looper.getMainLooper()).idle()
    }

    @Test fun subtitleSurfaceExistsOnlyWhileSubtitlesShow() {
        host.fit(16f / 9f)
        host.place(0, 0, 1080, 608)
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("no subtitles, no subtitle layer", View.GONE, subtitles.visibility)

        showSubtitles(true)
        assertEquals(View.VISIBLE, subtitles.visibility)
        showSubtitles(false)
        assertEquals(View.GONE, subtitles.visibility)

        // A new video starts with no subtitles, even when the last one had them.
        showSubtitles(true)
        host.open()
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(View.GONE, subtitles.visibility)
    }
}
