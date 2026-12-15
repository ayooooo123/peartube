package com.peartube.app

import android.media.AudioManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AudioFocusDenialTest {
    @Test
    fun aDeniedFocusRequestPausesPlayback() {
        assertEquals(MediaAction.Pause, actionAfterFocusRequest(AudioManager.AUDIOFOCUS_REQUEST_FAILED))
    }

    @Test
    fun aGrantedFocusRequestLeavesPlaybackRunning() {
        assertNull(actionAfterFocusRequest(AudioManager.AUDIOFOCUS_REQUEST_GRANTED))
    }
}
