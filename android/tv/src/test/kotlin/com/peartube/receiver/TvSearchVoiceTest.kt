package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Settings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvSearchVoiceTest {
    @get:Rule
    val rule = createEmptyComposeRule()

    private companion object {
        const val ACTION = "dev.parakeet.tvvoice.ACTION_TRANSCRIPT"
        const val EXTRA = "dev.parakeet.tvvoice.EXTRA_TEXT"
    }

    // Reached by name, so this file also compiles where TV Search does not yet listen for voice transcripts.
    private class VoiceRegistration(
        cls: Class<*>,
        context: Context,
        lifecycle: Lifecycle,
        onTranscript: (String) -> Unit,
    ) {
        private val value: Any = cls
            .getConstructor(Context::class.java, Lifecycle::class.java, Function1::class.java)
            .newInstance(context, lifecycle, onTranscript)

        fun start() {
            value.javaClass.getMethod("start").invoke(value)
        }

        fun stop() {
            value.javaClass.getMethod("stop").invoke(value)
        }
    }

    private fun voiceRegistrationClass(): Class<*> {
        val cls = runCatching {
            Class.forName("com.peartube.receiver.TvSearchVoiceRegistration")
        }.getOrNull()
        assertNotNull("TV Search listens for on-device voice transcripts", cls)
        return cls!!
    }

    private fun lifecycleOwner(): Pair<LifecycleOwner, LifecycleRegistry> {
        val owner = object : LifecycleOwner {
            override val lifecycle: Lifecycle = LifecycleRegistry(this)
        }
        return owner to (owner.lifecycle as LifecycleRegistry)
    }

    private fun transcriptIntent(text: String?): Intent =
        Intent(ACTION).apply {
            if (text != null) putExtra(EXTRA, text)
        }

    private fun deliver(context: Context, intent: Intent) {
        context.sendBroadcast(intent)
        shadowOf(Looper.getMainLooper()).idle()
    }

    @Test
    fun actionAndExtraInsertTranscriptIntoSearchQueryAndBlankOrMissingIsIgnored() {
        val registrationClass = voiceRegistrationClass()
        val context = ApplicationProvider.getApplicationContext<Context>()
        val model = TvModel(context, ReceiverWorker(context))
        val (owner, registry) = lifecycleOwner()
        registry.currentState = Lifecycle.State.RESUMED

        val registration = VoiceRegistration(registrationClass, context, owner.lifecycle) { transcript ->
            model.submitSearch(transcript)
        }
        registration.start()
        try {
            deliver(context, transcriptIntent("  harbor lantern  "))
            assertEquals("harbor lantern", model.searchQuery.value)

            deliver(context, transcriptIntent("   "))
            deliver(context, transcriptIntent(null))
            deliver(context, Intent("dev.parakeet.tvvoice.ACTION_OTHER").putExtra(EXTRA, "ignored"))
            assertEquals("blank, missing, and unrelated broadcasts must not change the query", "harbor lantern", model.searchQuery.value)

            registry.currentState = Lifecycle.State.CREATED
            deliver(context, transcriptIntent("background"))
            assertEquals("stopped screen must not receive transcripts", "harbor lantern", model.searchQuery.value)
        } finally {
            registration.stop()
        }
    }

    @Test
    fun searchScreenWiringListensOnlyWhileSearchTabIsShown() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        Settings(tracker = "a".repeat(64)).save(File(context.noBackupFilesDir, "cast"))
        val model = TvModel(context, ReceiverWorker(context))
        model.selectTab(TvTab.Search)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.setup().get().setContent { TvRootScreen(model = model) }
            rule.waitForIdle()

            deliver(context, transcriptIntent("  harbor lantern  "))
            rule.waitForIdle()
            assertEquals("harbor lantern", model.searchQuery.value)
            assertEquals("a voice transcript starts the search", "harbor lantern", model.catalogSearch.value.query)
            assertEquals("a voice transcript records the search", listOf("harbor lantern"), model.searchHistory.value.map { it.query })

            model.selectTab(TvTab.Home)
            rule.waitForIdle()
            deliver(context, transcriptIntent("after leaving search"))
            rule.waitForIdle()
            assertEquals("the search screen listens only while it is shown", "harbor lantern", model.searchQuery.value)
            assertEquals(listOf("harbor lantern"), model.searchHistory.value.map { it.query })
        } finally {
            controller.destroy()
        }
    }

    @Test
    fun transcriptArrivesAfterCreatedMovesToStarted() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val received = mutableListOf<String>()
        val (owner, registry) = lifecycleOwner()
        registry.currentState = Lifecycle.State.CREATED
        val registration = VoiceRegistration(voiceRegistrationClass(), context, owner.lifecycle) { received += it }
        registration.start()
        try {
            deliver(context, transcriptIntent("before started"))
            assertTrue("a created screen does not listen yet", received.isEmpty())

            registry.currentState = Lifecycle.State.STARTED
            deliver(context, transcriptIntent("after started"))
            assertEquals(listOf("after started"), received)
        } finally {
            registration.stop()
        }
    }

    @Test
    fun stopUnregistersEvenWhileLifecycleIsStillStarted() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val received = mutableListOf<String>()
        val (owner, registry) = lifecycleOwner()
        registry.currentState = Lifecycle.State.RESUMED
        val registration = VoiceRegistration(voiceRegistrationClass(), context, owner.lifecycle) { received += it }
        registration.start()
        try {
            deliver(context, transcriptIntent("before stop"))
            assertEquals(listOf("before stop"), received)

            registration.stop()
            deliver(context, transcriptIntent("after stop"))
            assertEquals("stopped screen must not receive transcripts", listOf("before stop"), received)
        } finally {
            registration.stop()
        }
    }

    @Test
    fun oneBroadcastInvokesTheCallbackExactlyOnce() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val received = mutableListOf<String>()
        val (owner, registry) = lifecycleOwner()
        registry.currentState = Lifecycle.State.RESUMED
        val registration = VoiceRegistration(voiceRegistrationClass(), context, owner.lifecycle) { received += it }
        registration.start()
        try {
            deliver(context, transcriptIntent("harbor lantern"))
            assertEquals("a transcript is delivered once", listOf("harbor lantern"), received)
        } finally {
            registration.stop()
        }
    }

    @Test
    fun registrationListensAgainAfterBackground() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val received = mutableListOf<String>()
        val (owner, registry) = lifecycleOwner()
        registry.currentState = Lifecycle.State.RESUMED
        val registration = VoiceRegistration(voiceRegistrationClass(), context, owner.lifecycle) { received += it }
        registration.start()
        try {
            deliver(context, transcriptIntent("foreground"))
            registry.currentState = Lifecycle.State.CREATED
            deliver(context, transcriptIntent("background"))
            assertEquals(listOf("foreground"), received)

            registry.currentState = Lifecycle.State.RESUMED
            deliver(context, transcriptIntent("foreground again"))
            assertEquals(listOf("foreground", "foreground again"), received)
        } finally {
            registration.stop()
        }
    }
}
