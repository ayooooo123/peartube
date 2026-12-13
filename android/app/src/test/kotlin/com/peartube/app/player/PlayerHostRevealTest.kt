package com.peartube.app.player

import android.app.Activity
import android.app.Application
import android.graphics.SurfaceTexture
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Drives the real PlayerHost and its SurfaceView callbacks; only the JNI calls are faked. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    instrumentedPackages = ["com.peartube.app.player"],
    shadows = [ShadowNativePlayer::class],
)
class PlayerHostRevealTest {
    private val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    private val host = PlayerHost(activity)
    private val audioOnly = mutableListOf<Boolean>()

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
        val surface = Surface(SurfaceTexture(false))
        val holder = object : SurfaceHolder by fake {
            override fun getSurface(): Surface = surface
        }
        val callback = fake.callbacks.single()
        callback.surfaceCreated(holder)
        assertEquals("a bound video Surface decodes video", false, audioOnly.last())
        return callback to holder
    }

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
    fun showingAgainAfterTheSurfaceWasLostWaitsForItsRebind() {
        val (callback, holder) = openAndBindVideoSurface()
        host.setBackgroundAudioHidden(true)
        callback.surfaceDestroyed(holder)
        host.setBackgroundAudioHidden(false)
        assertEquals("no Surface yet: keep decoding audio only", true, audioOnly.last())
        callback.surfaceCreated(holder)
        assertEquals("rebound Surface decodes video", false, audioOnly.last())
    }
}
