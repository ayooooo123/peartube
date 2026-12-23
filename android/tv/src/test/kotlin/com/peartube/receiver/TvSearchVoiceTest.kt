package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Looper
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvSearchVoiceTest {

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
        val registrationClass = runCatching {
            Class.forName("com.peartube.receiver.TvSearchVoiceRegistration")
        }.getOrNull()
        assertNotNull("TV Search listens for on-device voice transcripts", registrationClass)

        val context = ApplicationProvider.getApplicationContext<Context>()
        val model = TvModel(context, ReceiverWorker(context))
        val (owner, registry) = lifecycleOwner()
        registry.currentState = Lifecycle.State.RESUMED

        val registration = VoiceRegistration(registrationClass!!, context, owner.lifecycle) { transcript ->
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
}
