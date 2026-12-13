package com.peartube.app

import android.app.Activity
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Looper
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowActivity

/** Robolectric's ActivityTaskManager reports a PiP budget of 0; this reports the budget that the test sets. */
@Implements(Activity::class)
class PipBudgetShadowActivity : ShadowActivity() {
    companion object {
        var budget = 3
    }

    @Implementation
    protected fun getMaxNumPictureInPictureActions(): Int = budget
}

// The System PiP buttons follow Grayjay: Background, then the play button, which sends Pause while the video plays and
// Play while it is paused. No seek button, so a Pixel (budget 3) never shows a lone rewind.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, shadows = [PipBudgetShadowActivity::class])
class PipActionsTest {
    private val activity = Robolectric.buildActivity(MainActivity::class.java).get()

    private data class Shown(val title: String, val description: String, val icon: Int, val action: String?)

    private fun shown(budget: Int, playing: Boolean): List<Shown> {
        PipBudgetShadowActivity.budget = budget
        return activity.buildPipActions(playing).map {
            Shown(it.title.toString(), it.contentDescription.toString(), it.icon.resId, shadowOf(it.actionIntent).savedIntent.action)
        }
    }

    private val background = Shown("Background", "Play audio in background", R.drawable.ic_pip_headphones, ACTION_PIP_BACKGROUND)
    private val pause = Shown("Pause", "Pause video", android.R.drawable.ic_media_pause, ACTION_PIP_PAUSE)
    private val play = Shown("Play", "Play video", android.R.drawable.ic_media_play, ACTION_PIP_PLAY)

    @Test
    fun theActivityShowsBackgroundThenTheCommandThePlayButtonShowsForItsBudget() {
        for (budget in listOf(3, 4)) {
            assertEquals("playing, budget $budget", listOf(background, pause), shown(budget, playing = true))
            assertEquals("paused, budget $budget", listOf(background, play), shown(budget, playing = false))
        }
        assertEquals(listOf(pause), shown(1, playing = true))
        assertEquals(emptyList<Shown>(), shown(0, playing = true))
    }

    @Test
    fun eachTappedButtonReachesItsCallback() {
        val context = activity.applicationContext
        val calls = mutableListOf<Any>()
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                routePipAction(intent?.action, onMediaAction = { calls += it }, onBackgroundAudio = { calls += "background" })
            }
        }
        context.registerReceiver(receiver, pipActionFilter())
        try {
            PipBudgetShadowActivity.budget = 3
            for ((playing, expected) in listOf(true to MediaAction.Pause, false to MediaAction.Play)) {
                calls.clear()
                activity.buildPipActions(playing).forEach { it.actionIntent.send() }
                shadowOf(Looper.getMainLooper()).idle()
                assertEquals("playing=$playing", listOf("background", expected), calls)
            }
        } finally {
            context.unregisterReceiver(receiver)
        }
    }
}
