package com.peartube.app

import com.peartube.app.player.AudioFile
import com.peartube.app.player.ChosenAudio
import com.peartube.app.ui.audioFile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChosenAudioTest {
    // The person asks for a track, and then the player plays it.
    private fun choose(file: AudioFile, stream: Int) {
        ChosenAudio.ask(1, file, stream)
        ChosenAudio.playing(1, file, stream.takeIf { it >= 0 })
    }

    @Test
    fun aTrackThePlayerDidNotTakeIsNotRemembered() {
        val file = library("aa/refused")
        choose(file, 2)
        ChosenAudio.ask(1, file, 3)
        ChosenAudio.playing(1, file, 2)
        assertEquals(2, ChosenAudio.of(file))
    }

    @Test
    fun aTrackIsRememberedOnceItPlays() {
        val file = library("aa/late")
        ChosenAudio.ask(1, file, 3)
        repeat(2) { ChosenAudio.playing(1, file, 1) }
        assertNull(ChosenAudio.of(file))
        ChosenAudio.playing(1, file, 3)
        assertEquals(3, ChosenAudio.of(file))
    }

    @Test
    fun aTrackNobodyAskedForIsNotRemembered() {
        val file = library("aa/default")
        ChosenAudio.playing(1, file, 1)
        assertNull(ChosenAudio.of(file))
    }

    @Test
    fun anotherFileOrPlayerDoesNotConfirmATrack() {
        val asked = library("aa/asked")
        val next = library("bb/next")
        ChosenAudio.ask(1, asked, 3)
        ChosenAudio.playing(1, next, 3)
        ChosenAudio.playing(1, asked, 3)
        ChosenAudio.ask(1, asked, 3)
        ChosenAudio.playing(2, asked, 3)
        ChosenAudio.playing(1, asked, 3)
        assertNull(ChosenAudio.of(asked))
        assertNull(ChosenAudio.of(next))
    }

    private fun library(key: String, id: String = "imdb:tt0000001") = Entry(
        key = key,
        id = id,
        title = "Harbour Light",
        size = 5000,
        sha256 = "",
        local = false,
        streamUrl = "http://127.0.0.1:1/stream/$key",
    ).audioFile(null)

    @Test
    fun aLibraryCopyGoesByItsKeyAlsoWhenAnotherHasItsTitleAndSize() {
        choose(library("aa/one"), 3)
        assertEquals(3, ChosenAudio.of(library("aa/one")))
        // The same track number can be another track in another copy.
        assertNull(ChosenAudio.of(library("bb/two")))
    }

    // As AppModel builds it: without a known title the entry's id comes from the token, which is new at each play.
    private fun playing(token: String, candidate: String, size: Long, resultSize: Long = 0, id: String = "imdb:tt0000003") = Entry(
        key = "ext-stream:$token",
        id = id.ifBlank { "ext:$token" },
        title = "Harbour Light",
        size = resultSize,
        sha256 = "",
        local = false,
        streamUrl = "http://127.0.0.1:1/stream/$token",
        sourceKind = "external",
    ).audioFile(ActiveExternalPlayback(token, id, "Harbour Light", currentCandidateId = candidate, currentSizeBytes = size))

    @Test
    fun aCopyWhoseSizeOnlyTheSearchKnowsKeepsTheChosenTrack() {
        choose(playing("one", "", 5000), 2)
        assertEquals(2, ChosenAudio.of(playing("two", "", 5000)))
        assertNull(ChosenAudio.of(playing("three", "", 6000)))
    }

    @Test
    fun twoCopiesOfOneRoundedSizeAreTwoFiles() {
        choose(playing("one", "magnet:aa", 7000, 7000), 2)
        assertEquals(2, ChosenAudio.of(playing("two", "magnet:aa", 7000, 7000)))
        assertNull(ChosenAudio.of(playing("three", "magnet:bb", 7000, 7000)))
    }

    @Test
    fun aSearchResultWithoutAKnownTitleKeepsTheChosenTrack() {
        choose(playing("one", "magnet:cc", 7000, id = ""), 2)
        assertEquals(2, ChosenAudio.of(playing("two", "magnet:cc", 7000, id = "")))
        assertNull(ChosenAudio.of(playing("three", "magnet:dd", 7000, id = "")))
    }

    @Test
    fun aFileWithoutATitleGoesByItsKey() {
        choose(library("aa/three", id = ""), -1)
        assertEquals(-1, ChosenAudio.of(library("aa/three", id = "")))
        assertNull(ChosenAudio.of(library("bb/three", id = "")))
    }
}
