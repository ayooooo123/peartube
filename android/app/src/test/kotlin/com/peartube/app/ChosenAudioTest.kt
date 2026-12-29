package com.peartube.app

import com.peartube.app.player.AudioFile
import com.peartube.app.player.ChosenAudio
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChosenAudioTest {
    @Test
    fun aFileOpenedAgainKeepsTheChosenTrackAndAnotherCopyDoesNot() {
        ChosenAudio.choose(AudioFile("imdb:tt0000001", 5000, "ext-stream:one"), 3)
        assertEquals(3, ChosenAudio.of(AudioFile("imdb:tt0000001", 5000, "ext-stream:two")))
        // The same track number is another track in another copy.
        assertNull(ChosenAudio.of(AudioFile("imdb:tt0000001", 6000, "ext-stream:one")))
    }

    @Test
    fun aFileWithoutATitleGoesByItsKey() {
        ChosenAudio.choose(AudioFile("", 5000, "aa:0:10:0:5000"), -1)
        assertEquals(-1, ChosenAudio.of(AudioFile("", 5000, "aa:0:10:0:5000")))
        assertNull(ChosenAudio.of(AudioFile("", 5000, "bb:0:10:0:5000")))
    }
}
