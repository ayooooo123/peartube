package com.peartube.app.player

import android.app.Application
import android.media.AudioManager
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import kotlinx.coroutines.flow.StateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * HDR video dimmed while the system volume panel showed. While HDR video is on screen, the player
 * takes the volume keys, changes the media volume itself, and gives the app the level to show.
 * Other times the keys go on to the system.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class HdrVolumeKeysTest {
    private lateinit var audio: AudioManager
    private lateinit var host: PlayerHost

    @Before fun setUp() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        audio = activity.getSystemService(AudioManager::class.java)
        audio.setStreamVolume(AudioManager.STREAM_MUSIC, 5, 0)
        host = PlayerHost(activity)
    }

    // Loaded by name: CI proof runs this file against the base revision, where only an assertion failure proves the bug.
    private fun key(action: Int, code: Int, repeat: Int = 0): Boolean {
        val onKey = runCatching { PlayerHost::class.java.getMethod("onKey", KeyEvent::class.java) }.getOrNull()
        assertNotNull("the player takes volume keys over HDR video", onKey)
        return onKey!!.invoke(host, KeyEvent(0L, 1_000L + repeat, action, code, repeat)) as Boolean
    }

    private fun press(code: Int): Pair<Boolean, Boolean> = key(KeyEvent.ACTION_DOWN, code) to key(KeyEvent.ACTION_UP, code)

    private fun shownIndex(): Int {
        val flow = PlayerHost::class.java.getMethod("getVolume").invoke(host) as StateFlow<*>
        val level = flow.value
        assertNotNull("the app has a volume level to show", level)
        return level!!.javaClass.getMethod("getIndex").invoke(level) as Int
    }

    private val music get() = audio.getStreamVolume(AudioManager.STREAM_MUSIC)

    @Test fun hdrVideoOnScreenTakesVolumeKeysAndShowsTheLevel() {
        host.open()
        host.dynamicRange("HDR10", 10L)

        assertEquals(true to true, press(KeyEvent.KEYCODE_VOLUME_UP))
        assertEquals(6, music)
        assertEquals(6, shownIndex())

        // A held key steps on every repeat, and its single release is taken.
        assertTrue(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_VOLUME_DOWN))
        assertTrue(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_VOLUME_DOWN, repeat = 1))
        assertTrue(key(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_VOLUME_DOWN))
        assertEquals(4, music)
        assertEquals(4, shownIndex())
    }

    @Test fun sdrVideoLeavesVolumeKeysToTheSystem() {
        host.open()
        host.dynamicRange("SDR", 10L)

        assertEquals(false to false, press(KeyEvent.KEYCODE_VOLUME_UP))
        assertEquals(5, music)
    }

    @Test fun noVideoOrHiddenVideoLeavesVolumeKeysToTheSystem() {
        host.dynamicRange("HDR10", 10L)
        assertEquals("no video open", false to false, press(KeyEvent.KEYCODE_VOLUME_UP))

        host.open(hiddenForBackgroundAudio = true)
        host.dynamicRange("HDR10", 10L)
        assertEquals("background audio, no picture", false to false, press(KeyEvent.KEYCODE_VOLUME_UP))

        host.setBackgroundAudioHidden(false)
        assertTrue("picture shown again", press(KeyEvent.KEYCODE_VOLUME_UP).first)
        host.setPipMode(true)
        assertFalse("system PiP", key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_VOLUME_UP))
        assertEquals(6, music)
    }

    @Test fun otherKeysPassThrough() {
        host.open()
        host.dynamicRange("HDR10", 10L)

        assertEquals(false to false, press(KeyEvent.KEYCODE_DPAD_CENTER))
    }
}
