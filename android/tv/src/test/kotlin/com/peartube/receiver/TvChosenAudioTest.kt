package com.peartube.receiver

import com.peartube.app.player.ChosenAudio
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TvChosenAudioTest {
    private fun playing(token: String, size: Long) = TvActivePlayback(
        kind = TvPlaybackKind.External,
        title = "Harbour Light",
        streamUrl = "http://127.0.0.1:1/stream/$token",
        external = ActiveExternalPlayback(token = token, id = "imdb:tt0000002", currentSizeBytes = size),
    )

    @Test
    fun aRecoveredStreamKeepsTheChosenTrackAndAnotherCopyDoesNot() {
        ChosenAudio.choose(playing("one", 5000).audioFile, 2)
        assertEquals(2, ChosenAudio.of(playing("two", 5000).audioFile))
        assertNull(ChosenAudio.of(playing("three", 6000).audioFile))
    }
}
