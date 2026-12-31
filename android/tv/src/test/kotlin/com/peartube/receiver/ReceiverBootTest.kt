package com.peartube.receiver

import android.app.Application
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29, 34], application = Application::class)
class ReceiverBootTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val actions = listOf(
        Intent.ACTION_BOOT_COMPLETED,
        Intent.ACTION_MY_PACKAGE_REPLACED,
        "android.intent.action.QUICKBOOT_POWERON",
    )

    // Robolectric queues ordinary and foreground service requests together.
    private val bootContext = object : ContextWrapper(app) {
        var foregroundStarts = 0

        override fun startForegroundService(service: Intent): ComponentName? {
            foregroundStarts++
            return super.startForegroundService(service)
        }
    }

    // Start with the setting as stored on disk, independently of the current settings screen.
    private fun savedChoice(enabled: Boolean) {
        val prefs = app.getSharedPreferences("peartube_tv_receiver", Context.MODE_PRIVATE)
        assertTrue(prefs.edit().putBoolean("keep_receiver_available", enabled).commit())
    }

    @Test
    fun aVisibleLaunchRequestsPersistenceOnlyWhileEnabled() {
        savedChoice(true)
        ReceiverService.start(app)
        assertEquals(ComponentName(app, ReceiverService::class.java), shadowOf(app).nextStartedService?.component)
        savedChoice(false)
        ReceiverService.start(app)
        assertNull(shadowOf(app).nextStartedService)
    }

    @Test
    fun savedOffIgnoresBootAndPackageUpdates() {
        savedChoice(false)
        for (action in actions) {
            BootReceiver().onReceive(bootContext, Intent(action))
            assertNull(action, shadowOf(app).nextStartedService)
        }
        assertEquals(0, bootContext.foregroundStarts)
    }

    @Test
    fun savedOnStartsTheForegroundReceiverOnlyForBootAndPackageUpdates() {
        savedChoice(true)
        val receiver = ComponentName(app, ReceiverService::class.java)
        for ((index, action) in actions.withIndex()) {
            BootReceiver().onReceive(bootContext, Intent(action))
            assertEquals(action, index + 1, bootContext.foregroundStarts)
            assertEquals(action, receiver, shadowOf(app).nextStartedService?.component)
            assertNull(action, shadowOf(app).nextStartedService)
        }

        BootReceiver().onReceive(bootContext, Intent(Intent.ACTION_SCREEN_ON))
        assertNull(shadowOf(app).nextStartedService)
        assertEquals(actions.size, bootContext.foregroundStarts)
    }

    @Test
    fun optingOutCancelsAnAlreadyQueuedStart() {
        savedChoice(true)
        ReceiverService.start(app)
        val queued = requireNotNull(shadowOf(app).nextStartedService)
        savedChoice(false)
        assertRejectedStart(queued)
    }

    @Test
    fun stickyRestartRespectsSavedOff() {
        savedChoice(false)
        assertRejectedStart(null)
    }

    private fun assertRejectedStart(intent: Intent?) {
        // Stop at command delivery: onDestroy requires ReceiverApp, not the plain test Application.
        val service = Robolectric.setupService(ReceiverService::class.java)
        assertNull("The receiver must not announce itself before checking the saved choice",
            shadowOf(service).lastForegroundNotification)
        assertEquals(Service.START_NOT_STICKY, service.onStartCommand(intent, 0, 1))
        assertTrue(shadowOf(service).isStoppedBySelf)
        assertNull(shadowOf(service).lastForegroundNotification)
    }
}
