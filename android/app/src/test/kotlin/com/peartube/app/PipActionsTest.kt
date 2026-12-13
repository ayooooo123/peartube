package com.peartube.app

import android.app.Application
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Looper
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

// The System PiP buttons follow Grayjay: Background, then the play button, which sends Pause while the video plays and
// Play while it is paused. No seek button, so a Pixel (budget 3) never shows a lone rewind.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class PipActionsTest {
    private val context: Context = RuntimeEnvironment.getApplication()

    private data class Shown(val title: String, val description: String, val icon: Int, val action: String?)

    private fun shown(actions: List<RemoteAction>) = actions.map {
        Shown(it.title.toString(), it.contentDescription.toString(), it.icon.resId, shadowOf(it.actionIntent).savedIntent.action)
    }

    private val background = Shown("Background", "Play audio in background", R.drawable.ic_pip_headphones, ACTION_PIP_BACKGROUND)
    private val pause = Shown("Pause", "Pause video", android.R.drawable.ic_media_pause, ACTION_PIP_PAUSE)
    private val play = Shown("Play", "Play video", android.R.drawable.ic_media_play, ACTION_PIP_PLAY)

    @Test
    fun pixelAndTabletShowBackgroundThenTheCommandThePlayButtonShows() {
        for (budget in listOf(3, 4)) {
            assertEquals("playing, budget $budget", listOf(background, pause), shown(buildPipRemoteActions(context, true, budget)))
            assertEquals("paused, budget $budget", listOf(background, play), shown(buildPipRemoteActions(context, false, budget)))
        }
        assertEquals(listOf(pause), shown(buildPipRemoteActions(context, true, 1)))
    }

    @Test
    fun eachTappedButtonReachesItsCallback() {
        val calls = mutableListOf<Any>()
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                routePipAction(intent?.action, onMediaAction = { calls += it }, onBackgroundAudio = { calls += "background" })
            }
        }
        context.registerReceiver(receiver, pipActionFilter())
        try {
            for ((playing, expected) in listOf(true to MediaAction.Pause, false to MediaAction.Play)) {
                calls.clear()
                for (button in buildPipRemoteActions(context, playing, 3)) button.actionIntent.send()
                shadowOf(Looper.getMainLooper()).idle()
                assertEquals("playing=$playing", listOf("background", expected), calls)
            }
        } finally {
            context.unregisterReceiver(receiver)
        }
    }
}
