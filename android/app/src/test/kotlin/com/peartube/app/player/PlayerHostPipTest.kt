package com.peartube.app.player

import android.app.Activity
import android.app.Application
import android.graphics.SurfaceTexture
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/**
 * System PiP transitions through the real PlayerHost and its SurfaceView callbacks; only the JNI
 * calls are faked. Frames reach the screen while a video Surface is bound and the host is not
 * draining audio only, and the views fill the PiP window.
 */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    instrumentedPackages = ["com.peartube.app.player"],
    shadows = [PlayerHostRevealTest.ShadowNativePlayer::class],
)
class PlayerHostPipTest {
    private val controller = Robolectric.buildActivity(Activity::class.java).setup()
    private val activity = controller.get()
    private val host = PlayerHost(activity)
    private val audioOnly = mutableListOf<Boolean>()
    private val surfaces = mutableListOf<Surface>()
    private val textures = mutableListOf<SurfaceTexture>()

    // Each step runs even when an assertion or an earlier step failed, so no recurring callback,
    // Surface, texture or activity outlives its test.
    @After
    fun tearDown() {
        try {
            host.destroy()
        } finally {
            try {
                surfaces.forEach { it.release() }
            } finally {
                try {
                    textures.forEach { it.release() }
                } finally {
                    controller.pause().stop().destroy()
                }
            }
        }
    }

    private fun videoView(): SurfaceView {
        fun walk(v: View): List<SurfaceView> = when (v) {
            is SurfaceView -> listOf(v)
            is ViewGroup -> (0 until v.childCount).flatMap { walk(v.getChildAt(it)) }
            else -> emptyList()
        }
        return walk(activity.findViewById(android.R.id.content)).first() // PlayerViews adds video before subtitles
    }

    private fun root(): View = videoView().parent as View

    /** The current views' video Surface callback and a holder with a real Surface. */
    private fun videoSurface(): Pair<SurfaceHolder.Callback, SurfaceHolder> {
        val fake = shadowOf(videoView()).fakeSurfaceHolder
        val texture = SurfaceTexture(false).also { textures += it }
        val surface = Surface(texture).also { surfaces += it }
        val holder = object : SurfaceHolder by fake {
            override fun getSurface(): Surface = surface
        }
        return fake.callbacks.single() to holder
    }

    private fun openInSlotAndBind(): Pair<SurfaceHolder.Callback, SurfaceHolder> {
        host.setBackgroundAudioListener { audioOnly += it }
        host.open()
        host.place(0, 0, 1080, 608)
        val (callback, holder) = videoSurface()
        callback.surfaceCreated(holder)
        assertEquals("a bound video Surface decodes video", false, audioOnly.last())
        return callback to holder
    }

    private fun assertFillsPipWindow() {
        assertEquals("shown in the PiP window", View.VISIBLE, root().visibility)
        assertEquals("fills the PiP window", ViewGroup.LayoutParams.MATCH_PARENT, root().layoutParams.width)
        assertEquals("fills the PiP window", ViewGroup.LayoutParams.MATCH_PARENT, root().layoutParams.height)
    }

    // Seamless PiP resizes the window; the Surface stays bound, so video never stops.
    @Test
    fun enteringAndLeavingPipKeepsDecodingVideoOnTheBoundSurface() {
        openInSlotAndBind()
        val bound = audioOnly.size
        host.setPipMode(true)
        assertFillsPipWindow()
        host.setPipMode(false)
        assertEquals("no audio-only drain across PiP", emptyList<Boolean>(), audioOnly.drop(bound))
        assertEquals("back in its slot", 1080, root().layoutParams.width)
    }

    // Screen off and on, or a fast expand and re-enter: the PiP window stops, and its Surface
    // goes and comes back.
    @Test
    fun aPipSurfaceRecreatedAfterTheWindowStoppedDecodesVideoAgain() {
        val (callback, holder) = openInSlotAndBind()
        host.setPipMode(true)
        callback.surfaceDestroyed(holder)
        assertEquals("no Surface: audio only", true, audioOnly.last())
        callback.surfaceCreated(holder)
        assertEquals("rebound Surface decodes video", false, audioOnly.last())
        assertFillsPipWindow()
    }

    // The PiP Background action hides the player and moves the task back, which ends PiP and
    // stops the window. Coming back to the app recreates the Surface behind the hidden player:
    // audio only until the user shows the video again.
    @Test
    fun theBackgroundActionFromPipStaysAudioOnlyUntilTheVideoIsShownAgain() {
        val (callback, holder) = openInSlotAndBind()
        host.setPipMode(true)
        host.setBackgroundAudioHidden(true)
        host.setPipMode(false)
        callback.surfaceDestroyed(holder)
        callback.surfaceCreated(holder)
        assertEquals("still in Background Audio: audio only", true, audioOnly.last())
        host.setBackgroundAudioHidden(false)
        assertEquals("shown again on the rebound Surface", false, audioOnly.last())
        assertEquals("shown again", View.VISIBLE, root().visibility)
    }

    // Autoplay opens the next video while PiP shows: the new views fill the PiP window.
    @Test
    fun theNextVideoOpenedInPipFillsThePipWindowAndDecodesVideo() {
        openInSlotAndBind()
        host.setPipMode(true)
        host.open()
        assertFillsPipWindow()
        val (callback, holder) = videoSurface()
        callback.surfaceCreated(holder)
        assertEquals("the new Surface decodes video", false, audioOnly.last())
    }

    // The next video opens while the player is hidden for Background Audio and PiP shows; the
    // user then shows the video again in the PiP window.
    @Test
    fun aVideoOpenedHiddenInPipFillsThePipWindowWhenShown() {
        openInSlotAndBind()
        host.setPipMode(true)
        host.open(hiddenForBackgroundAudio = true)
        val (callback, holder) = videoSurface()
        callback.surfaceCreated(holder)
        host.setBackgroundAudioHidden(false)
        assertFillsPipWindow()
        assertEquals("the new Surface decodes video", false, audioOnly.last())
    }
}
