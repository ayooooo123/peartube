package com.peartube.receiver

import com.peartube.app.AcquireJob
import com.peartube.app.ExternalSaveState
import org.junit.Assert.assertEquals
import org.junit.Test

// The saves on a clock that the test sets: each job list comes with the time at which the TV applies it.
class TvSavesTest {
    private val item = TvSaveItem.of("yt-abc", audio = false)

    private fun s1(status: String, plugin: String) =
        AcquireJob(jobId = "s1", id = "yt-abc", plugin = plugin, status = status)

    // The TV follows s1, a job of [plugin] that the job list of read 1 showed running at 0 s.
    private fun following(plugin: String) =
        TvSaves().jobs(listOf(s1("transferring", plugin)), snapshot = 1, mark = 1, now = 0)

    // What the video page and its Save button show for the item, with no library item on screen.
    private fun TvSaves.shown() = state(listOf(item), entries = emptyList())

    // The job lists leave out s1, a Soulseek job, from 1 s on. At 60 s the save goes on, and Save stays blocked. The
    // list at 62 s ends the save: the item waits for a library list, and a tap on Save then reads a job list first.
    @Test fun aSoulseekSaveEndsAMinuteAfterTheFirstJobListThatLeftItsJobOut() {
        var saves = following("soulseek").jobs(emptyList(), snapshot = 2, mark = 2, now = 1_000)
        saves = saves.jobs(emptyList(), snapshot = 3, mark = 3, now = 60_000)
        assertEquals("59 s after the first job list without s1", ExternalSaveState.Saving, saves.shown())

        saves = saves.jobs(emptyList(), snapshot = 4, mark = 4, now = 62_000)
        assertEquals(
            "the saves that run 61 s after the first job list without s1",
            emptyMap<TvSaveItem, TvSave>(),
            saves.running,
        )
        assertEquals("the done saves then", mapOf(item to 4L), saves.done)
        assertEquals("the items whose job can still run then", setOf(item), saves.mayStillRun)
        assertEquals("after a library list without the item", ExternalSaveState.Unsaved, saves.listed(5).shown())
    }

    // The job lists leave out s1 at 1 s, show it running at 50 s, and leave it out again from 55 s: the minute starts
    // over at 55 s.
    @Test fun aJobListThatShowsTheSoulseekJobRunningStartsTheMinuteOver() {
        var saves = following("soulseek").jobs(emptyList(), snapshot = 2, mark = 2, now = 1_000)
        saves = saves.jobs(listOf(s1("transferring", "soulseek")), snapshot = 3, mark = 3, now = 50_000)
        saves = saves.jobs(emptyList(), snapshot = 4, mark = 4, now = 55_000)
        saves = saves.jobs(emptyList(), snapshot = 5, mark = 5, now = 114_000)
        assertEquals("59 s after s1 left the job lists again", ExternalSaveState.Saving, saves.shown())

        saves = saves.jobs(emptyList(), snapshot = 6, mark = 6, now = 116_000)
        assertEquals("the done saves 61 s after s1 left the job lists again", mapOf(item to 6L), saves.done)
    }

    // The engine lists a job of another provider, or of the acquirer, from the save on until the job is dismissed: the
    // first job list from after the save that leaves the job out ends the save at once.
    @Test fun aJobListThatLeavesOutAJobOfAnotherProviderEndsItsSaveAtOnce() {
        for (plugin in listOf("youtube", "soundcloud", "rumble", "http-acquire")) {
            val saves = following(plugin).jobs(emptyList(), snapshot = 2, mark = 2, now = 1_000)
            assertEquals(
                "the saves that run after a job list without the $plugin job",
                emptyMap<TvSaveItem, TvSave>(),
                saves.running,
            )
            assertEquals("the done saves after a job list without the $plugin job", mapOf(item to 2L), saves.done)
            assertEquals("the items whose $plugin job can still run", emptySet<TvSaveItem>(), saves.mayStillRun)
        }
    }
}
