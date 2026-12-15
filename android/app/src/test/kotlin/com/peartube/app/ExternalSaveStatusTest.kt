package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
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

        fun key(pageId: String, audioOnly: Boolean): String =
            top().getMethod("externalSaveKey", String::class.java, Boolean::class.javaPrimitiveType)
                .invoke(null, pageId, audioOnly) as String

        fun requested(saves: Any, key: String): Any =
            saves().getMethod("requested", String::class.java).invoke(saves, key)

        fun submitted(saves: Any, key: String, job: AcquireJob): Any =
            saves().getMethod("submitted", String::class.java, AcquireJob::class.java).invoke(saves, key, job)

        fun requestEnded(saves: Any, key: String): Any =
            saves().getMethod("requestEnded", String::class.java).invoke(saves, key)

        fun reconcile(saves: Any, listed: List<AcquireJob>, vanishedDone: Set<String>): Any =
            saves().getMethod("reconcile", List::class.java, Set::class.java).invoke(saves, listed, vanishedDone)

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

    private fun status(saves: Any, jobs: List<AcquireJob> = emptyList(), library: Set<String> = emptySet()) =
        Api.status(
            watch = watch,
            pageId = pageId,
            saves = saves,
            libraryIds = library,
            activeAcquireIds = jobs.filter { it.isActive }.map { it.id }.toSet(),
        )

    private fun video(saves: Any, jobs: List<AcquireJob> = emptyList()) = status(saves, jobs).first
    private fun audio(saves: Any, jobs: List<AcquireJob> = emptyList()) = status(saves, jobs).second

    @Test
    fun audioSaveShowsSavingUntilItsJobIsDoneThenSaved() {
        val key = Api.key(pageId, audioOnly = true)
        var saves = Api.requested(Api.empty(), key)
        assertEquals("tap", "Saving", audio(saves))

        val running = job("j1", "yt:0011223344556677889a:s01e01", "downloading")
        saves = Api.requestEnded(Api.submitted(saves, key, running), key)
        assertEquals("job runs", "Saving", audio(saves, listOf(running)))
        saves = Api.reconcile(saves, listOf(running), emptySet())
        assertEquals("job still runs", "Saving", audio(saves, listOf(running)))

        val done = running.copy(status = "done")
        saves = Api.reconcile(saves, listOf(done), emptySet())
        assertEquals("job done", "Saved", audio(saves, listOf(done)))
        assertEquals("the video button stays", "Unsaved", video(saves, listOf(done)))
    }

    @Test
    fun videoSaveShowsSavingUntilItsJobIsDoneThenInLibrary() {
        val key = Api.key(pageId, audioOnly = false)
        var saves = Api.requested(Api.empty(), key)
        assertEquals("tap", "Saving", video(saves))

        val running = job("j2", watch.acquireId, "queued")
        saves = Api.requestEnded(Api.submitted(saves, key, running), key)
        assertEquals("job runs", "Saving", video(saves, listOf(running)))

        val done = running.copy(status = "done")
        saves = Api.reconcile(saves, listOf(done), emptySet())
        assertEquals("job done", "Saved", video(saves, listOf(done)))
        assertEquals("the audio button stays", "Unsaved", audio(saves, listOf(done)))
    }

    @Test
    fun jobThatLeavesTheListAfterRunningCountsAsDone() {
        val key = Api.key(pageId, audioOnly = true)
        val saves = Api.submitted(Api.requested(Api.empty(), key), key, job("j3", "yt:x:s01e01", "downloading"))

        assertEquals("not listed yet", "Saving", audio(Api.reconcile(saves, emptyList(), emptySet())))
        assertEquals("gone after running", "Saved", audio(Api.reconcile(saves, emptyList(), setOf("j3"))))
    }

    @Test
    fun failedOrCancelledSaveBringsTheButtonBack() {
        val key = Api.key(pageId, audioOnly = true)
        val running = job("j4", "yt:x:s01e01", "downloading")
        val saves = Api.submitted(Api.requested(Api.empty(), key), key, running)

        assertEquals("job failed", "Unsaved", audio(Api.reconcile(saves, listOf(running.copy(status = "failed")), emptySet())))
        assertEquals("job cancelled", "Unsaved", audio(Api.reconcile(saves, listOf(running.copy(status = "cancelled")), emptySet())))
        assertEquals("request failed", "Unsaved", audio(Api.requestEnded(Api.requested(Api.empty(), key), key)))
    }

    @Test
    fun videoAlreadyInLibraryShowsInLibraryAndAudioStaysSaveable() {
        assertEquals("Saved" to "Unsaved", status(Api.empty(), library = setOf(watch.acquireId)))
    }
}
