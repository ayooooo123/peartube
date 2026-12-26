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
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

/** Drives the real PlayerHost and its SurfaceView callbacks; only the JNI calls are faked. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    instrumentedPackages = ["com.peartube.app.player"],
    shadows = [PlayerHostRevealTest.ShadowNativePlayer::class],
)
class PlayerHostRevealTest {
    /** JNI boundary only: the JVM has no libpeartube. Every Surface binds and retires at once. */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    class ShadowNativePlayer {
        companion object {
            private var nextId = 0L

            @JvmStatic @Implementation
            fun __staticinitialize__() {}

            @JvmStatic @Implementation
            fun registerSurface(surface: Surface, role: Int): Long = ++nextId

            @JvmStatic @Implementation
            fun surfaceRegistrationError(id: Long): String? = null

            @JvmStatic @Implementation
            fun retireSurface(id: Long, keepReceipt: Boolean): Int = 1

            @JvmStatic @Implementation
            fun surfaceRetirementStatus(id: Long): Int = 1

            @JvmStatic @Implementation
            fun setDisplayVsync(hwVsyncNs: Long, periodNs: Long) {}
        }
    }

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
            host.destroy() // stops the vsync and retirement callbacks and closes the views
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

    private fun openAndBindVideoSurface(): Pair<SurfaceHolder.Callback, SurfaceHolder> {
        host.setBackgroundAudioListener { audioOnly += it }
        host.open()
        val fake = shadowOf(videoView()).fakeSurfaceHolder
        val texture = SurfaceTexture(false).also { textures += it }
        val surface = Surface(texture).also { surfaces += it }
        val holder = object : SurfaceHolder by fake {
            override fun getSurface(): Surface = surface
        }
        val callback = fake.callbacks.single()
        callback.surfaceCreated(holder)
        assertEquals("a bound video Surface decodes video", false, audioOnly.last())
        return callback to holder
    }

    // Background Audio from PiP when the window does not stop (moveTaskToBack skipped, or the
    // user returns before onStop): the SurfaceView keeps its Surface, so no surfaceCreated
    // arrives to end the drain. Video stayed frozen on its last frame while audio played.
    @Test
    fun showingAStillBoundSurfaceAgainEndsTheAudioOnlyDrain() {
        openAndBindVideoSurface()
        host.setBackgroundAudioHidden(true)
        assertEquals("hidden for background audio", true, audioOnly.last())
        // The window keeps running: Android neither destroys nor recreates the Surface.
        host.setBackgroundAudioHidden(false)
        assertEquals("video shown again on its still-bound Surface", false, audioOnly.last())
    }

    @Test
    fun hidingAndShowingAStillBoundSurfaceReportsEachChangeOnce() {
        openAndBindVideoSurface()
        val bound = audioOnly.size
        host.setBackgroundAudioHidden(true)
        host.setBackgroundAudioHidden(false)
        assertEquals("audio only, then video again", listOf(true, false), audioOnly.drop(bound))
    }

    // The window stopped while hidden: the Surface is gone, so frames resume only after rebind.
    @Test
    fun showingAgainAfterTheSurfaceWasLostWaitsForItsRebind() {
        val (callback, holder) = openAndBindVideoSurface()
        host.setBackgroundAudioHidden(true)
        callback.surfaceDestroyed(holder)
        host.setBackgroundAudioHidden(false)
        assertEquals("no Surface yet: keep decoding audio only", true, audioOnly.last())
        callback.surfaceCreated(holder)
        assertEquals("rebound Surface decodes video", false, audioOnly.last())
    }

    // The Surface goes before the player is hidden: showing it again still waits for the rebind.
    @Test
    fun aSurfaceLostBeforeHidingStillWaitsForItsRebind() {
        val (callback, holder) = openAndBindVideoSurface()
        callback.surfaceDestroyed(holder)
        assertEquals("a lost Surface drains audio only", true, audioOnly.last())
        host.setBackgroundAudioHidden(true)
        host.setBackgroundAudioHidden(false)
        assertEquals("no Surface yet: keep decoding audio only", true, audioOnly.last())
        callback.surfaceCreated(holder)
        assertEquals("rebound Surface decodes video", false, audioOnly.last())
    }

    // A binding of retired views must not end the drain for replacement views that have no Surface yet.
    @Test
    fun reopeningForgetsTheRetiredViewsBinding() {
        openAndBindVideoSurface()
        host.open(hiddenForBackgroundAudio = true)
        assertEquals("replacement views open hidden", true, audioOnly.last())
        host.setBackgroundAudioHidden(false)
        assertEquals("the replacement Surface is not bound yet", true, audioOnly.last())
    }
}
