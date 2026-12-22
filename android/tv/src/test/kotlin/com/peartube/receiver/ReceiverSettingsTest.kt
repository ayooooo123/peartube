package com.peartube.receiver

import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29, 34], application = ReceiverApp::class, qualifiers = "w960dp-h540dp-land-tvdpi")
@OptIn(ExperimentalTestApi::class)
class ReceiverSettingsTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val app = ApplicationProvider.getApplicationContext<ReceiverApp>()
    private val active = mutableListOf<Boolean>()

    @Before
    fun observeNetworkLifetime() {
        // Keep the real settings, activity callbacks and foreground service. Record the requests to
        // activate the network instead of binding ports or starting an engine in the test process.
        val owner = ReflectionHelpers.getField<ReceiverAvailability>(app, "availability")
        val observe: (Boolean) -> Unit = { active.add(it) }
        ReflectionHelpers.setField(owner, "onActiveChanged", observe)
        app.setKeepReceiverAvailable(false)
    }

    @Test
    fun stickyRestartRequiresPromotionAndRevocationStopsListeningImmediately() {
        app.setKeepReceiverAvailable(true)
        val controller = Robolectric.buildService(ReceiverService::class.java).create()
        try {
            val service = controller.get()
            assertTrue(active.isEmpty())
            assertEquals(Service.START_STICKY, service.onStartCommand(null, 0, 1))
            assertNotNull(shadowOf(service).lastForegroundNotification)
            assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE, service.foregroundServiceType)
            assertEquals(listOf(true), active)
            app.setKeepReceiverAvailable(false)
            assertEquals(ReceiverService::class.java.name, shadowOf(app).nextStoppedService?.component?.className)
            assertEquals(listOf(true, false), active)
        } finally {
            controller.destroy()
        }
        assertEquals(listOf(true, false), active)
    }

    @Test
    fun optingOutDuringBootCompletesForegroundDeliveryWithoutStartingTheReceiver() {
        app.setKeepReceiverAvailable(true)
        BootReceiver().onReceive(app, Intent(Intent.ACTION_BOOT_COMPLETED))
        val queued = requireNotNull(shadowOf(app).nextStartedService)
        app.setKeepReceiverAvailable(false)
        assertNull(shadowOf(app).nextStoppedService)
        val controller = Robolectric.buildService(ReceiverService::class.java).create()
        val service = controller.get()
        try {
            assertEquals(Service.START_NOT_STICKY, service.onStartCommand(queued, 0, 1))
            assertNotNull(shadowOf(service).lastForegroundNotification)
            assertTrue(shadowOf(service).isStoppedBySelf)
            assertTrue(active.isEmpty())
        } finally {
            controller.destroy()
        }
        assertTrue(shadowOf(service).isForegroundStopped)
        assertFalse(ReceiverPreference.read(app))
        assertTrue(active.isEmpty())
    }

    @Test
    fun refusedPromotionDoesNotStartTheNetworkOrClearTheChoice() {
        app.setKeepReceiverAvailable(true)
        val controller = Robolectric.buildService(ReceiverService::class.java).create()
        try {
            val service = controller.get()
            shadowOf(service).setThrowInStartForeground(SecurityException("Permission denied"))
            assertEquals(Service.START_NOT_STICKY, service.onStartCommand(null, 0, 1))
            assertTrue(shadowOf(service).isStoppedBySelf)
            assertTrue(active.isEmpty())
            assertTrue(ReceiverPreference.read(app))
        } finally {
            controller.destroy()
        }
    }

    @Test
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun remoteChangesTheSavedChoiceWithoutStoppingTheVisibleReceiver() {
        // Robolectric starts native graphics in touch mode. A TV remote uses D-pad focus.
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            val activity = controller.setup().windowFocusChanged(true).get()
            activity.setContent { Box(Modifier.background(TvBg)) { TvAccountScreen(app.model) } }
            val label = "Keep receiver available"
            rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(label))
            val receiver = rule.onNodeWithText(label)
            receiver.assertIsDisplayed().assertIsOff().performSemanticsAction(SemanticsActions.RequestFocus)
            receiver.assertIsFocused()
            rule.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
            receiver.assertIsOn().assertIsFocused()
            assertTrue(ReceiverPreference.read(app))
            assertEquals(ReceiverService::class.java.name, shadowOf(app).nextStartedService?.component?.className)
            System.getenv("PEARTUBE_TV_SCREENSHOT_DIR")?.takeIf { it.isNotBlank() }?.let { path ->
                val content = activity.findViewById<View>(android.R.id.content)
                val image = Bitmap.createBitmap(content.width, content.height, Bitmap.Config.ARGB_8888)
                rule.runOnIdle { content.draw(Canvas(image)) }
                File(path, "android-tv-receiver-enabled.png").outputStream().use {
                    assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
                }
            }
            rule.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
            receiver.assertIsOff().assertIsFocused()
            assertFalse(ReceiverPreference.read(app))
            assertEquals(listOf(true), active)
        } finally {
            controller.pause().stop().destroy()
        }
        assertEquals(listOf(true, false), active)
    }
}
