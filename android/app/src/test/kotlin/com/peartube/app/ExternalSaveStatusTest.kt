package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The external video page follows a save from the tap until its job ends. The cases replay the job lists that
 * the relay returns for one save. An audio save gets a music track id, not the acquire id of the page.
 */
class ExternalSaveStatusTest {
    /**
     * ExternalSaves and externalSaveStatus, loaded by name: CI proof runs this file against the base revision
     * too, where they are missing, and only an assertion failure there proves the regression.
     */
    private object Api {
        private val savesType = runCatching { Class.forName("com.peartube.app.ExternalSaves") }.getOrNull()
        private val statusKt = runCatching { Class.forName("com.peartube.app.ExternalSaveStatusKt") }.getOrNull()

        private fun saves(): Class<*> = assertLoaded(savesType)
        private fun top(): Class<*> = assertLoaded(statusKt)

        private fun assertLoaded(type: Class<*>?): Class<*> {
            assertNotNull("the external video page tracks its own saves", type)
            return type!!
        }

        fun empty(): Any = saves().getDeclaredConstructor().newInstance()

        private val orderType = runCatching { Class.forName("com.peartube.app.JobListOrder") }.getOrNull()

        fun order(): Any {
            assertNotNull("the job list rejects an answer older than one already applied", orderType)
            return orderType!!.getDeclaredConstructor().newInstance()
        }

        fun start(order: Any): Long = order.javaClass.getMethod("start").invoke(order) as Long

        fun next(order: Any): Long = order.javaClass.getMethod("getNext").invoke(order) as Long

        fun accept(order: Any, snapshot: Long): Boolean =
            order.javaClass.getMethod("accept", Long::class.javaPrimitiveType!!).invoke(order, snapshot) as Boolean

        fun key(pageId: String, audioOnly: Boolean): String =
            top().getMethod("externalSaveKey", String::class.java, Boolean::class.javaPrimitiveType)
                .invoke(null, pageId, audioOnly) as String

        fun requested(saves: Any, key: String): Any =
            saves().getMethod("requested", String::class.java).invoke(saves, key)

        /** [after] is the number of the next job list request, as the model passes it. */
        fun submitted(saves: Any, key: String, job: AcquireJob, after: Long): Any =
            method(saves(), "submitted", String::class.java, AcquireJob::class.java, Long::class.javaPrimitiveType!!)
                .invoke(saves, key, job, after)

        fun requestEnded(saves: Any, key: String): Any =
            saves().getMethod("requestEnded", String::class.java).invoke(saves, key)

        /** Applies the job list of request number [snapshot]. */
        fun reconcile(saves: Any, listed: List<AcquireJob>, snapshot: Long): Any =
            method(saves(), "reconcile", List::class.java, Long::class.javaPrimitiveType!!)
                .invoke(saves, listed, snapshot)

        /** The library now holds the items with these lowercase ids. */
        fun library(saves: Any, libraryIds: Set<String>): Any =
            method(saves(), "library", Set::class.java).invoke(saves, libraryIds)

        private fun method(type: Class<*>, name: String, vararg params: Class<*>): java.lang.reflect.Method {
            val found = runCatching { type.getMethod(name, *params) }.getOrNull()
            assertNotNull("ExternalSaves has $name with the expected parameters", found)
            return found!!
        }

        /** The (video, audio) button states, by name: Unsaved, Saving or Saved. */
        fun status(
            watch: DiscoverWatchResult,
            pageId: String,
            saves: Any,
            libraryIds: Set<String>,
            activeAcquireIds: Set<String>,
        ): Pair<String, String> {
            val status = top().getMethod(
                "externalSaveStatus",
                DiscoverWatchResult::class.java,
                String::class.java,
                saves(),
                Set::class.java,
                Set::class.java,
            ).invoke(null, watch, pageId, saves, libraryIds, activeAcquireIds)!!
            fun state(getter: String) = status.javaClass.getMethod(getter).invoke(status).toString()
            return state("getVideo") to state("getAudio")
        }
    }

    private val pageId = "youtube:dQw4w9WgXcQ"
    private val watch = DiscoverWatchResult(
        id = pageId,
        webpageUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        acquireId = "clip:abcdef0123456789",
    )

    private fun job(jobId: String, id: String, status: String) = AcquireJob(jobId = jobId, id = id, status = status)

    private fun status(
        saves: Any,
        jobs: List<AcquireJob> = emptyList(),
        library: Set<String> = emptySet(),
        page: DiscoverWatchResult = watch,
    ) =
        Api.status(
            watch = page,
            pageId = pageId,
            saves = saves,
            libraryIds = library,
            activeAcquireIds = jobs.filter { it.isActive }.map { it.id }.toSet(),
        )

    private fun video(saves: Any, jobs: List<AcquireJob> = emptyList(), library: Set<String> = emptySet()) =
        status(saves, jobs, library).first
    private fun audio(saves: Any, jobs: List<AcquireJob> = emptyList(), library: Set<String> = emptySet()) =
        status(saves, jobs, library).second

    @Test
    fun audioSaveShowsSavingUntilItsJobIsDoneThenSaved() {
        val key = Api.key(pageId, audioOnly = true)
        var saves = Api.requested(Api.empty(), key)
        assertEquals("tap", "Saving", audio(saves))

        val running = job("j1", "yt:0011223344556677889a:s01e01", "downloading")
        saves = Api.requestEnded(Api.submitted(saves, key, running, after = 1), key)
        assertEquals("job runs", "Saving", audio(saves, listOf(running)))
        saves = Api.reconcile(saves, listOf(running), snapshot = 1)
        assertEquals("job still runs", "Saving", audio(saves, listOf(running)))

        val done = running.copy(status = "done")
        saves = Api.reconcile(saves, listOf(done), snapshot = 2)
        assertEquals("job done", "Saved", audio(saves, listOf(done)))
        assertEquals("the video button stays", "Unsaved", video(saves, listOf(done)))
    }

    @Test
    fun videoSaveShowsSavingUntilItsJobIsDoneThenInLibrary() {
        val key = Api.key(pageId, audioOnly = false)
        var saves = Api.requested(Api.empty(), key)
        assertEquals("tap", "Saving", video(saves))

        val running = job("j2", watch.acquireId, "queued")
        saves = Api.requestEnded(Api.submitted(saves, key, running, after = 1), key)
        assertEquals("job runs", "Saving", video(saves, listOf(running)))

        val done = running.copy(status = "done")
        saves = Api.reconcile(saves, listOf(done), snapshot = 1)
        assertEquals("job done", "Saved", video(saves, listOf(done)))
        assertEquals("the audio button stays", "Unsaved", audio(saves, listOf(done)))
    }

    // A job that leaves the list was dismissed or dropped, not finished: an engine that restarts mid-transfer lists
    // its jobs again, and only a done job is saved.
    @Test
    fun jobThatLeavesTheListAfterRunningIsNotSaved() {
        val key = Api.key(pageId, audioOnly = true)
        val running = job("j3", "yt:x:s01e01", "downloading")
        val saves = Api.submitted(Api.requested(Api.empty(), key), key, running, after = 1)

        assertEquals("missing from the first complete list after submission", "Unsaved", audio(Api.reconcile(saves, emptyList(), snapshot = 1)))
        val listed = Api.reconcile(saves, listOf(running), snapshot = 1)
        assertEquals("gone after running", "Unsaved", audio(Api.reconcile(listed, emptyList(), snapshot = 2)))
    }

    // The same through the reducer that base already has, for each job kind: the answer of a restarting engine
    // (no jobs) or of a slow start (only the acquirer's jobs) never makes a running save "Saved".
    @Test
    fun noJobKindIsSavedByAnAnswerThatLacksIt() {
        val acquirerOnly = listOf(AcquireJob(jobId = "http-1", plugin = "http-acquire", status = "done"))
        for (kind in listOf("soulseek", "youtube", "soundcloud", "rumble")) {
            for ((case, answer) in listOf("engine restart" to emptyList(), "slow backfill" to acquirerOnly)) {
                val key = Api.key(pageId, audioOnly = true)
                val running = AcquireJob(jobId = "$kind-1", id = "yt:x:s01e01", plugin = kind, status = "transferring")
                val saves = Api.submitted(Api.requested(Api.empty(), key), key, running, after = 1)
                val listed = Api.reconcile(saves, listOf(running), snapshot = 1)
                val after = audio(Api.reconcile(listed, answer, snapshot = 2))
                assertTrue("$kind, $case: the save is not Saved (was $after)", after != "Saved")
            }
        }
    }

    // A job list request that started before the acquire request returned cannot show the new job. Its late
    // answer must never end the save, even after a newer list showed the job running.
    @Test
    fun jobListOlderThanTheSaveNeverEndsIt() {
        val key = Api.key(pageId, audioOnly = true)
        val running = job("j5", "yt:x:s01e01", "downloading")
        var saves = Api.submitted(Api.requested(Api.empty(), key), key, running, after = 5)

        saves = Api.reconcile(saves, emptyList(), snapshot = 4)
        assertEquals("old list before the new one", "Saving", audio(saves, listOf(running)))
        saves = Api.reconcile(saves, listOf(running), snapshot = 5)
        saves = Api.reconcile(saves, emptyList(), snapshot = 4)
        assertEquals("old list after the new one", "Saving", audio(saves, listOf(running)))
        saves = Api.reconcile(saves, listOf(running.copy(status = "done")), snapshot = 6)
        assertEquals("job done", "Saved", audio(saves))
    }

    // A list that started before the save answers after a newer list showed the save running. Applied, its
    // empty job list would replace the running job, and the phone would stop its poll with Saving stuck.
    @Test
    fun lateAnswerOfAnOlderJobListIsRejected() {
        val order = Api.order()
        val key = Api.key(pageId, audioOnly = true)
        val running = job("j6", "yt:x:s01e01", "downloading")

        val beforeSave = Api.start(order)
        var saves = Api.submitted(Api.requested(Api.empty(), key), key, running, after = Api.next(order))
        val fresh = Api.start(order)
        assertTrue("fresh list", Api.accept(order, fresh))
        saves = Api.reconcile(saves, listOf(running), fresh)

        assertFalse("late answer of the older list", Api.accept(order, beforeSave))
        assertEquals("still saving", "Saving", audio(saves, listOf(running)))
        assertTrue("a newer list", Api.accept(order, Api.start(order)))
    }

    // A finished save counts as saved until the library shows its item, then only while the library holds it.
    // After the user removes the item (here, on another device, or with a new library after a settings
    // change), the page must offer Save again, not keep the old saved state until the app restarts.
    @Test
    fun finishedSaveFollowsTheLibraryOnceItShowsTheItem() {
        val audioKey = Api.key(pageId, audioOnly = true)
        val videoKey = Api.key(pageId, audioOnly = false)
        val audioId = "yt:0011223344556677889a:s01e01"
        val audioJob = job("j7", audioId.uppercase(), "downloading")
        val clipJob = job("j8", watch.acquireId, "downloading")
        var saves = Api.submitted(Api.requested(Api.empty(), audioKey), audioKey, audioJob, after = 1)
        saves = Api.submitted(Api.requested(saves, videoKey), videoKey, clipJob, after = 1)
        saves = Api.reconcile(saves, listOf(audioJob, clipJob), snapshot = 1)
        saves = Api.reconcile(saves, listOf(audioJob.copy(status = "done"), clipJob.copy(status = "done")), snapshot = 2)
        assertEquals("audio saved, library not loaded yet", "Saved", audio(saves))
        assertEquals("video saved, library not loaded yet", "Saved", video(saves))

        val both = setOf(audioId, watch.acquireId)
        saves = Api.library(saves, both)
        assertEquals("audio in library", "Saved", audio(saves, library = both))
        assertEquals("video in library", "Saved", video(saves, library = both))

        val onlyVideo = setOf(watch.acquireId)
        assertEquals("audio removed", "Unsaved", audio(saves, library = onlyVideo))
        assertEquals("video stays", "Saved", video(saves, library = onlyVideo))
        assertEquals("video removed", "Unsaved", video(saves, library = setOf(audioId)))
        assertEquals("empty library", "Unsaved", audio(saves))
        assertEquals("library loaded again", "Saved", audio(saves, library = both))
    }

    @Test
    fun failedOrCancelledSaveBringsTheButtonBack() {
        val key = Api.key(pageId, audioOnly = true)
        val running = job("j4", "yt:x:s01e01", "downloading")
        val saves = Api.submitted(Api.requested(Api.empty(), key), key, running, after = 1)

        assertEquals("job failed", "Unsaved", audio(Api.reconcile(saves, listOf(running.copy(status = "failed")), snapshot = 1)))
        assertEquals("job cancelled", "Unsaved", audio(Api.reconcile(saves, listOf(running.copy(status = "cancelled")), snapshot = 1)))
        assertEquals("request failed", "Unsaved", audio(Api.requestEnded(Api.requested(Api.empty(), key), key)))
    }

    @Test
    fun videoAlreadyInLibraryShowsInLibraryAndAudioStaysSaveable() {
        assertEquals("Saved" to "Unsaved", status(Api.empty(), library = setOf(watch.acquireId)))
        assertEquals("relay flag only", "Saved" to "Unsaved", status(Api.empty(), page = watch.copy(inLibrary = true)))
    }

    /** A save of [job] for [key] that finished and that the library has shown. */
    private fun listedSave(key: String, job: AcquireJob): Any {
        val saves = Api.submitted(Api.requested(Api.empty(), key), key, job.copy(status = "done"), after = 1)
        return Api.library(saves, setOf(job.id.lowercase()))
    }

    // The page reloaded while the saved video was in the library, so the relay set inLibrary. Then another
    // device removed the video. The live library no longer holds it, and that must win over the old flag, also
    // while the user saves the video again and after that new save fails.
    @Test
    fun liveLibraryWinsOverAnOldInLibraryFlagAfterRemoval() {
        val reloaded = watch.copy(inLibrary = true)
        val key = Api.key(pageId, audioOnly = false)
        var saves = listedSave(key, job("j9", watch.acquireId, "done"))

        assertEquals("in library", "Saved", status(saves, library = setOf(watch.acquireId), page = reloaded).first)
        assertEquals("removed elsewhere", "Unsaved", status(saves, page = reloaded).first)

        saves = Api.requested(saves, key)
        assertEquals("save again", "Saving", status(saves, page = reloaded).first)
        val retry = job("j11", watch.acquireId, "downloading")
        saves = Api.submitted(saves, key, retry, after = 2)
        assertEquals("new job runs", "Saving", status(saves, listOf(retry), page = reloaded).first)
        saves = Api.reconcile(saves, listOf(retry.copy(status = "failed")), snapshot = 2)
        assertEquals("new save failed", "Unsaved", status(saves, page = reloaded).first)
    }

    // The relay also sets inLibrary when an item has the same title. A saved audio copy of this video has that
    // title, but the video itself is not in the library, so Save video must stay.
    @Test
    fun audioCopyWithTheSameTitleLeavesSaveVideo() {
        val audioId = "yt:0011223344556677889a:s01e01"
        val reloaded = watch.copy(inLibrary = true)
        val saves = listedSave(Api.key(pageId, audioOnly = true), job("j10", audioId, "done"))

        assertEquals("Unsaved" to "Saved", status(saves, library = setOf(audioId), page = reloaded))
    }
}
