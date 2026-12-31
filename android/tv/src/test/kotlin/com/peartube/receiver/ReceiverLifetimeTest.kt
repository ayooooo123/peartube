package com.peartube.receiver

import android.app.Activity
import android.content.Intent
import android.net.wifi.WifiManager
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.Job
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowPowerManager
import org.robolectric.util.ReflectionHelpers

/** Runs the app's own callbacks, service, locks and listener. Only the engine never starts. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29, 34], application = ReceiverApp::class)
class ReceiverLifetimeTest {
    private val app = ApplicationProvider.getApplicationContext<ReceiverApp>()
    private val wifi = app.getSystemService(WifiManager::class.java)

    @Before
    fun withoutAnEngine() {
        ReflectionHelpers.setField(app.worker, "engine", Job().apply { complete() })
    }

    @After
    fun release() {
        app.remoteServer.stop()
    }

    private fun assertRunning(running: Boolean) {
        assertEquals(running, app.worker.isActive)
        assertEquals("Wi-Fi and multicast locks", if (running) 2 else 0, shadowOf(wifi).activeLockCount)
        assertEquals("CPU wake lock", running, ShadowPowerManager.getLatestWakeLock()?.isHeld == true)
        assertEquals("Storage receiver", running,
            shadowOf(app).registeredReceivers.any { it.intentFilter.hasAction(Intent.ACTION_MEDIA_MOUNTED) })
        val deadline = System.nanoTime() + 5_000_000_000L
        while ((app.remoteServer.listeningPort != 0) != running) {
            assertTrue("Phone remote listening should be $running", System.nanoTime() < deadline)
            Thread.sleep(5)
        }
    }

    @Test
    fun homeReleasesEverythingWhileTheReceiverIsOff() {
        app.setKeepReceiverAvailable(false)
        val screen = Robolectric.buildActivity(Activity::class.java).setup()
        assertRunning(true)
        screen.pause().stop()
        assertRunning(false)
        screen.restart().resume()
        assertRunning(true)
        screen.pause().stop().destroy()
        assertRunning(false)
    }

    @Test
    fun homeKeepsTheReceiverUntilItIsSwitchedOff() {
        app.setKeepReceiverAvailable(true)
        val screen = Robolectric.buildActivity(Activity::class.java).setup()
        val service = Robolectric.buildService(ReceiverService::class.java).create().startCommand(0, 1)
        try {
            screen.pause().stop()
            assertRunning(true)
            app.setKeepReceiverAvailable(false)
            assertRunning(false)
        } finally {
            service.destroy()
            screen.destroy()
        }
        assertRunning(false)
    }
}
