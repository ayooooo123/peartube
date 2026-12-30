package com.peartube.app.player

import org.junit.Assert.assertEquals
import org.junit.Test

class VideoCoverTest {
    private val loading = PlayerState()
    private val playing = PlayerState(positionMs = 90_000, buffering = false, videoWidth = 3840, videoHeight = 2160)
    private val lost = playing.copy(error = "unsupported video", videoWidth = null, videoHeight = null)

    private fun check(name: String, state: PlayerState, covered: Boolean, lost: Boolean) {
        assertEquals("$name: covered", covered, state.coversVideo(state.error))
        assertEquals("$name: lost", lost, state.lostVideo)
    }

    @Test fun aLostVideoStaysCovered() {
        check("lost", lost, covered = true, lost = true)
        check("paused", lost.copy(playing = false), covered = true, lost = true)
        check("seek", lost.copy(positionMs = 0, buffering = true, requestedSeekGeneration = 2), covered = true, lost = true)
        check("after the seek", lost.copy(positionMs = 5_000, requestedSeekGeneration = 2), covered = true, lost = true)
    }

    @Test fun aPictureIsNeverCovered() {
        check("playing", playing, covered = false, lost = false)
        check("stalled", playing.copy(buffering = true), covered = false, lost = false)
        check("sound failed", playing.copy(error = "no sound"), covered = false, lost = false)
    }

    @Test fun nothingIsLostBeforeTheFirstPictureOrWithoutAVideo() {
        check("loading", loading, covered = true, lost = false)
        check("size known, no picture", loading.copy(videoWidth = 1920), covered = true, lost = false)
        check("sound only", loading.copy(positionMs = 5_000, buffering = false), covered = true, lost = false)
    }

    /** The mini player hides the error while a recovery runs, so it covers the old picture. Full screen passes the error. */
    @Test fun aRecoveryFromTheStartCoversTheOldPictureInTheMiniPlayer() {
        val recovering = playing.copy(error = "no sound", buffering = true, positionMs = 0)
        assertEquals("mini player", true, recovering.coversVideo(null))
        assertEquals("full screen", false, recovering.coversVideo(recovering.error))
    }

    @Test fun aFilmThatCannotOpenIsCovered() {
        assertEquals(true, loading.coversVideo("cannot open"))
    }
}
