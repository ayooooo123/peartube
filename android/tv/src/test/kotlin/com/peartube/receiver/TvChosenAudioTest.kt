package com.peartube.receiver

import com.peartube.app.Entry
import com.peartube.app.player.AudioFile
import com.peartube.app.player.ChosenAudio
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TvChosenAudioTest {
    // The person asks for a track, and then the player plays it.
    private fun choose(file: AudioFile, stream: Int) {
        ChosenAudio.ask(1, file, stream)
        ChosenAudio.playing(1, file, stream)
    }

    private fun playing(token: String, size: Long, candidate: String = "") = TvActivePlayback(
        kind = TvPlaybackKind.External,
        title = "Harbour Light",
        streamUrl = "http://127.0.0.1:1/stream/$token",
        external = ActiveExternalPlayback(token = token, id = "imdb:tt0000002", currentCandidateId = candidate, currentSizeBytes = size),
    )

    private fun library(key: String) = TvActivePlayback(
        kind = TvPlaybackKind.Local,
        title = "Harbour Light",
        streamUrl = "http://127.0.0.1:1/stream/$key",
        entry = Entry(
            key = key,
            id = "imdb:tt0000001",
            title = "Harbour Light",
            size = 5000,
            sha256 = "",
            local = false,
            streamUrl = "http://127.0.0.1:1/stream/$key",
        ),
    )

    @Test
    fun aLibraryCopyGoesByItsKeyAlsoWhenAnotherHasItsTitleAndSize() {
        choose(library("aa/one").audioFile, 3)
        assertEquals(3, ChosenAudio.of(library("aa/one").audioFile))
        assertNull(ChosenAudio.of(library("bb/two").audioFile))
    }

    @Test
    fun aRecoveredStreamKeepsTheChosenTrackAndAnotherCopyDoesNot() {
        choose(playing("one", 5000).audioFile, 2)
        assertEquals(2, ChosenAudio.of(playing("two", 5000).audioFile))
        assertNull(ChosenAudio.of(playing("three", 6000).audioFile))
    }

    @Test
    fun twoCopiesOfOneRoundedSizeAreTwoFiles() {
        choose(playing("one", 7000, "magnet:aa").audioFile, 2)
        assertEquals(2, ChosenAudio.of(playing("two", 7000, "magnet:aa").audioFile))
        assertNull(ChosenAudio.of(playing("three", 7000, "magnet:bb").audioFile))
    }
}
