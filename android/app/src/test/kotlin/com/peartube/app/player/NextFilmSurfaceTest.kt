package com.peartube.app.player

import android.app.Activity
import android.app.Application
import android.graphics.SurfaceTexture
import android.os.Looper
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.time.Duration

/** The next film gets a Surface of its own, whatever the decoder of the last film does with the old one. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    instrumentedPackages = ["com.peartube.app.player"],
    shadows = [NextFilmSurfaceTest.ShadowNativePlayer::class],
)
class NextFilmSurfaceTest {
    /** JNI boundary only. [release] is the native answer for a Surface that is being given back. */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    class ShadowNativePlayer {
        companion object {
            const val PENDING = 0
            const val RELEASED = 1
            const val UNPROVED = 2
            var release = RELEASED
            private var nextId = 0L

            @JvmStatic @Implementation
            fun __staticinitialize__() {}

            @JvmStatic @Implementation
            fun registerSurface(surface: Surface, role: Int): Long = ++nextId

            @JvmStatic @Implementation
            fun surfaceRegistrationError(id: Long): String? = null

            @JvmStatic @Implementation
            fun retireSurface(id: Long, keepReceipt: Boolean): Int = release

            @JvmStatic @Implementation
            fun surfaceRetirementStatus(id: Long): Int = release

            @JvmStatic @Implementation
            fun setDisplayVsync(hwVsyncNs: Long, periodNs: Long) {}
        }
    }

    private val controller = Robolectric.buildActivity(Activity::class.java).setup()
    private val activity = controller.get()
    private val host = PlayerHost(activity)
    private val textures = mutableListOf<SurfaceTexture>()
    private val surfaces = mutableListOf<Surface>()

    @After
    fun tearDown() {
        ShadowNativePlayer.release = ShadowNativePlayer.RELEASED
        host.destroy()
        surfaces.forEach { it.release() }
        textures.forEach { it.release() }
        controller.pause().stop().destroy()
    }

    /** The video views in the window; PlayerViews adds video before subtitles. */
    private fun videoViews(): List<SurfaceView> {
        fun walk(v: View): List<SurfaceView> = when (v) {
            is SurfaceView -> listOf(v)
            is ViewGroup -> (0 until v.childCount).flatMap { walk(v.getChildAt(it)) }
            else -> emptyList()
        }
        return walk(activity.findViewById(android.R.id.content)).filterIndexed { i, _ -> i % 2 == 0 }
    }

    /** Opens a film and binds its video Surface, as Android does. */
    private fun openFilm(): SurfaceView {
        host.open()
        val view = videoViews().single()
        val fake = shadowOf(view).fakeSurfaceHolder
        val surface = Surface(SurfaceTexture(false).also { textures += it }).also { surfaces += it }
        val holder = object : SurfaceHolder by fake {
            override fun getSurface(): Surface = surface
        }
        fake.callbacks.single().surfaceCreated(holder)
        return view
    }

    private fun pass(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    @Test
    fun aFilmAfterADecoderErrorGetsANewSurfaceAtOnce() {
        val failed = openFilm()
        ShadowNativePlayer.release = ShadowNativePlayer.UNPROVED
        host.close()
        host.open()
        pass(100)
        assertNotSame("the next film has its own view", failed, videoViews().singleOrNull())
        assertEquals("one video view in the window", 1, videoViews().size)
    }

    @Test
    fun aDecoderThatNeverLetsGoDoesNotHoldTheNextFilm() {
        val stuck = openFilm()
        ShadowNativePlayer.release = ShadowNativePlayer.PENDING
        host.close()
        host.open()
        pass(1_000)
        assertSame("a slow decoder gets a moment", stuck, videoViews().single())
        // The engine gives a film without a Surface up after 5 s.
        pass(2_000)
        assertNotSame("the next film has its own view", stuck, videoViews().singleOrNull())
        assertEquals("one video view in the window", 1, videoViews().size)
    }

    @Test
    fun aGoodFilmAfterAGoodFilmWaitsForTheOldSurfaceToBeFree() {
        val first = openFilm()
        ShadowNativePlayer.release = ShadowNativePlayer.PENDING
        host.close()
        host.open()
        pass(200)
        assertSame("the old Surface is still in use", first, videoViews().single())
        ShadowNativePlayer.release = ShadowNativePlayer.RELEASED
        pass(100)
        val second = videoViews().single()
        assertNotSame("the next film has its own view", first, second)
        pass(10_000)
        assertSame("the second film keeps its view", second, videoViews().single())
    }
}
