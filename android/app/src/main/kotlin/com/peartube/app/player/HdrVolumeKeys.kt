package com.peartube.app.player

import android.media.AudioManager
import android.view.KeyEvent
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** The media volume to show: [index] of [max] steps. [at] is the key's event time, so each press restarts the display. */
data class VolumeLevel(val index: Int, val max: Int, val muted: Boolean, val at: Long)

/**
 * Changes the media volume for the volume keys while HDR video is on screen, without the system
 * volume panel. The panel blurs what is under it, so SurfaceFlinger composites every layer under
 * it, the HDR video too, on the GPU until the panel closes, and the video dims for that time.
 * The app shows the new [level] itself. At other times, the keys go to the system as before.
 * UI thread only.
 */
internal class HdrVolumeKeys(private val audio: AudioManager?) {
    private val shown = MutableStateFlow<VolumeLevel?>(null)
    val level: StateFlow<VolumeLevel?> = shown

    // Keys whose ACTION_DOWN this took: their ACTION_UP is taken too, so the system never sees half a press.
    private val held = mutableSetOf<Int>()

    /** True when the key was taken. */
    fun onKey(event: KeyEvent, hdrOnScreen: Boolean): Boolean {
        val direction = when (event.keyCode) {
            KeyEvent.KEYCODE_VOLUME_UP -> AudioManager.ADJUST_RAISE
            KeyEvent.KEYCODE_VOLUME_DOWN -> AudioManager.ADJUST_LOWER
            KeyEvent.KEYCODE_VOLUME_MUTE -> AudioManager.ADJUST_TOGGLE_MUTE
            else -> return false
        }
        if (event.action == KeyEvent.ACTION_UP) return held.remove(event.keyCode)
        if (event.action != KeyEvent.ACTION_DOWN) return false
        if (audio == null || !hdrOnScreen || audio.isVolumeFixed) {
            held.remove(event.keyCode)
            return false
        }
        held += event.keyCode
        // A held mute key toggles once; held up and down keys step on every repeat.
        if (event.repeatCount == 0 || direction != AudioManager.ADJUST_TOGGLE_MUTE) {
            audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction, 0)
        }
        shown.value = VolumeLevel(
            index = audio.getStreamVolume(AudioManager.STREAM_MUSIC),
            max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC),
            muted = audio.isStreamMute(AudioManager.STREAM_MUSIC),
            at = event.eventTime,
        )
        return true
    }
}
