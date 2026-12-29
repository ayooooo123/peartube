package com.peartube.app

import com.peartube.app.player.AudioFile
import com.peartube.app.player.ChosenAudio
import com.peartube.app.ui.audioFile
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

    private fun playing(token: String, candidate: String, size: Long, resultSize: Long = 0) = Entry(
        key = "ext-stream:$token",
        id = "imdb:tt0000003",
        title = "Harbour Light",
        size = resultSize,
        sha256 = "",
        local = false,
        streamUrl = "http://127.0.0.1:1/stream/$token",
        sourceKind = "external",
    ).audioFile(ActiveExternalPlayback(token, "imdb:tt0000003", "Harbour Light", currentCandidateId = candidate, currentSizeBytes = size))

    @Test
    fun aCopyWhoseSizeOnlyTheSearchKnowsKeepsTheChosenTrack() {
        ChosenAudio.choose(playing("one", "", 5000), 2)
        assertEquals(2, ChosenAudio.of(playing("two", "", 5000)))
    }

    @Test
    fun twoCopiesOfOneRoundedSizeAreTwoFiles() {
        ChosenAudio.choose(playing("one", "magnet:aa", 7000, 7000), 2)
        assertEquals(2, ChosenAudio.of(playing("two", "magnet:aa", 7000, 7000)))
        assertNull(ChosenAudio.of(playing("three", "magnet:bb", 7000, 7000)))
    }

    @Test
    fun aFileWithoutATitleGoesByItsKey() {
        ChosenAudio.choose(AudioFile("", 5000, "aa:0:10:0:5000"), -1)
        assertEquals(-1, ChosenAudio.of(AudioFile("", 5000, "aa:0:10:0:5000")))
        assertNull(ChosenAudio.of(AudioFile("", 5000, "bb:0:10:0:5000")))
    }
}
