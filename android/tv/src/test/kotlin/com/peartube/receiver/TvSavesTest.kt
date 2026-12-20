package com.peartube.receiver

import com.peartube.app.AcquireJob
import com.peartube.app.Entry
import com.peartube.app.ExternalSaveState
import com.peartube.app.MusicMeta
import org.junit.Assert.assertEquals
import org.junit.Test

/** The saves that the TV follows, and the one state that the video page, the player and a tap on Save show. */
class TvSavesTest {
    private val id = "clip:abcdef0123456789"
    private val video = TvSaveItem.of(id, audio = false)
    private val audio = TvSaveItem.of(id, audio = true)
    private val videoItem = Entry(
        key = "c".repeat(64), id = id, title = "Sample video", size = 1L, sha256 = "", local = true,
        streamUrl = "/v1/stream/video",
    )
    private val audioCopy = videoItem.copy(
        key = "b".repeat(64), streamUrl = "/v1/stream/audio", music = MusicMeta(title = "Sample video"),
    )

    private fun job(jobId: String, status: String, audio: Boolean = false) = AcquireJob(
        jobId = jobId, id = id, status = status, music = if (audio) MusicMeta(title = "Sample video") else null,
    )

    // The TV read the done job when library search 3 had started. Search 3 can have read the library before the
    // engine put the video in it, so only the list of search 4 or later decides.
    @Test fun aLibraryListDecidesOnlyWhenItsSearchStartedAfterTheDoneRead() {
        val done = TvSaves().jobs(listOf(job("j1", "done")), snapshot = 1, mark = 3)
        assertEquals("after the done read", ExternalSaveState.Saved, done.state(listOf(video), emptyList()))
        assertEquals("needs a search", true, done.needsSearch(mark = 3))

        val early = done.listed(3)
        assertEquals("with the list of search 3", ExternalSaveState.Saved, early.state(listOf(video), emptyList()))
        val fresh = done.listed(4)
        assertEquals("with the list of search 4", ExternalSaveState.Unsaved, fresh.state(listOf(video), emptyList()))
        assertEquals("waits for a list after search 4", false, fresh.awaitsLibrary)
    }

    // The engine lists a done job until it forgets it. After a library list decided the item, that job must not hold
    // the item again at each later read of the job list.
    @Test fun aDoneJobHoldsItsItemOnce() {
        val decided = TvSaves().jobs(listOf(job("j1", "done")), snapshot = 1, mark = 0).listed(1)
        val again = decided.jobs(listOf(job("j1", "done")), snapshot = 2, mark = 1)
        assertEquals("at the next job list", ExternalSaveState.Unsaved, again.state(listOf(video), emptyList()))
        assertEquals("needs a search", false, again.needsSearch(mark = 1))
    }

    // The save request returned job j1 before the job lists show it. A list without j1 changes nothing until a list
    // showed it running; after that, a list without j1 means the job ended, and the save waits for a library list.
    @Test fun aSaveWhoseJobLeftTheListWaitsForTheLibrary() {
        val running = TvSaves().requested(video)
            .submitted(video, job("j1", "downloading"), nextList = 2, mark = 0)
            .requestEnded(video)
        val unseen = running.jobs(emptyList(), snapshot = 2, mark = 0)
        assertEquals("before a list showed j1", ExternalSaveState.Saving, unseen.state(listOf(video), emptyList()))

        val seen = unseen.jobs(listOf(job("j1", "downloading")), snapshot = 3, mark = 0)
        val ended = seen.jobs(emptyList(), snapshot = 4, mark = 0)
        assertEquals("after j1 left the list", ExternalSaveState.Saved, ended.state(listOf(video), emptyList()))
        assertEquals("needs a search", true, ended.needsSearch(mark = 0))
    }

    // An audio copy of a video can have the acquire id of the video. The music tags of the library item or of the job
    // tell them apart, so the audio copy or an audio save does not hold the Save button of the video.
    @Test fun anAudioCopyIsNotTheVideo() {
        val none = TvSaves()
        assertEquals("video, audio copy in the library", ExternalSaveState.Unsaved, none.state(listOf(video), listOf(audioCopy)))
        assertEquals("audio, audio copy in the library", ExternalSaveState.Saved, none.state(listOf(audio), listOf(audioCopy)))
        assertEquals("audio, video in the library", ExternalSaveState.Unsaved, none.state(listOf(audio), listOf(videoItem)))

        val audioSave = none.jobs(listOf(job("j2", "downloading", audio = true)), snapshot = 1, mark = 0)
        assertEquals("video, audio save runs", ExternalSaveState.Unsaved, audioSave.state(listOf(video), emptyList()))
        assertEquals("audio, audio save runs", ExternalSaveState.Saving, audioSave.state(listOf(audio), emptyList()))
    }
}
