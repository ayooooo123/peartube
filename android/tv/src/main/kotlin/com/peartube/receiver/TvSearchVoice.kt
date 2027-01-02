package com.peartube.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver

internal const val ACTION_TV_VOICE_TRANSCRIPT = "dev.parakeet.tvvoice.ACTION_TRANSCRIPT"
internal const val EXTRA_TV_VOICE_TEXT = "dev.parakeet.tvvoice.EXTRA_TEXT"

internal fun tvVoiceTranscript(intent: Intent?): String? {
    if (intent?.action != ACTION_TV_VOICE_TRANSCRIPT) return null
    return intent.getStringExtra(EXTRA_TV_VOICE_TEXT)?.trim()?.takeIf { it.isNotEmpty() }
}

/**
 * Listens for on-device remote-mic transcripts only while [lifecycle] is started.
 * The receiver is exported with ContextCompat's Android 13+/14+ flag form; callers stop it
 * when the search screen leaves composition so no receiver leaks.
 */
internal class TvSearchVoiceRegistration(
    context: Context,
    private val lifecycle: Lifecycle,
    private val onTranscript: (String) -> Unit,
) {
    private val appContext = context.applicationContext
    private var listening = false
    private var observerAttached = false
    private val filter = IntentFilter(ACTION_TV_VOICE_TRANSCRIPT)

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val transcript = tvVoiceTranscript(intent) ?: return
            onTranscript(transcript)
        }
    }

    private val observer = LifecycleEventObserver { _, event ->
        when (event) {
            Lifecycle.Event.ON_START -> register()
            Lifecycle.Event.ON_STOP, Lifecycle.Event.ON_DESTROY -> unregister()
            else -> Unit
        }
    }

    fun start() {
        if (!observerAttached) {
            lifecycle.addObserver(observer)
            observerAttached = true
        }
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) register()
    }

    fun stop() {
        if (observerAttached) {
            lifecycle.removeObserver(observer)
            observerAttached = false
        }
        unregister()
    }

    private fun register() {
        if (listening) return
        ContextCompat.registerReceiver(appContext, receiver, filter, ContextCompat.RECEIVER_EXPORTED)
        listening = true
    }

    private fun unregister() {
        if (!listening) return
        listening = false
        runCatching { appContext.unregisterReceiver(receiver) }
            .onFailure { err -> Log.w("PearTubeTV", "Voice receiver unregister failed: ${err.message}") }
    }
}
