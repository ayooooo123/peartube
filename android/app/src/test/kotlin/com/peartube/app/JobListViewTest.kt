package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The app's job list across an engine restart and a slow engine start, for each job kind. A job that an answer
 * lacks is never a finished download: no "Saved" notice, no saved track. Only an answer that shows it done ends it.
 */
class JobListViewTest {
    /**
     * JobListView, loaded by name: CI proof runs this file against the base revision too, where it is missing, and
     * only an assertion failure there proves the regression.
     */
    private object Api {
        private val viewType = runCatching { Class.forName("com.peartube.app.JobListView") }.getOrNull()
        private val savesType = runCatching { Class.forName("com.peartube.app.ExternalSaves") }.getOrNull()

        private fun view(): Class<*> {
            assertNotNull("the app keeps a job list view that an incomplete answer cannot empty", viewType)
            return viewType!!
        }

        /** A view after an answer that listed [jobs], with [active] running and the saves in [streaming]. */
        fun start(jobs: List<AcquireJob>, active: Set<String>, streaming: Map<String, String>): Any {
            val ctor = view().constructors.firstOrNull { it.parameterCount == 5 }
            assertNotNull("JobListView(jobs, active, seenDone, saves, streaming)", ctor)
            val saves = savesType!!.getDeclaredConstructor().newInstance()
            val seenDone = jobs.filter { it.isDone }.mapTo(HashSet()) { it.jobId }
            return ctor!!.newInstance(jobs, active, seenDone, saves, streaming)
        }

        fun apply(view: Any, listed: List<AcquireJob>, complete: Boolean, snapshot: Long): Step {
            val step = view().getMethod(
                "apply",
                List::class.java,
                Boolean::class.javaPrimitiveType,
                Long::class.javaPrimitiveType,
            ).invoke(view, listed, complete, snapshot)!!
            fun get(name: String) = step.javaClass.getMethod(name).invoke(step)
            val next = get("getView")!!
            @Suppress("UNCHECKED_CAST")
            return Step(
                view = next,
                jobs = next.javaClass.getMethod("getJobs").invoke(next) as List<AcquireJob>,
                completed = get("getCompleted") as List<AcquireJob>,
                savedTracks = get("getSavedTracks") as Set<String>,
                left = get("getLeft") as Boolean,
            )
        }
    }

    private data class Step(
        val view: Any,
        val jobs: List<AcquireJob>,
        val completed: List<AcquireJob>,
        val savedTracks: Set<String>,
        val left: Boolean,
    )

    private val kinds = listOf("soulseek", "youtube", "soundcloud", "rumble")
    private val trackKey = "track:1"
    private val other = AcquireJob(jobId = "http-1", plugin = "http-acquire", status = "done")

    private fun running(kind: String) =
        AcquireJob(jobId = "$kind-1", id = "$kind:album", title = "Album", plugin = kind, status = "transferring")

    private fun startView(job: AcquireJob) = Api.start(listOf(other, job), setOf(job.jobId), mapOf(trackKey to job.jobId))

    @Test
    fun slowEngineStartKeepsEveryRunningJob() {
        for (kind in kinds) {
            val job = running(kind)
            // The engine answers before it opened the provider job stores: only the acquirer's jobs.
            val step = Api.apply(startView(job), listOf(other), complete = false, snapshot = 1)
            assertTrue("$kind: the job stays listed", step.jobs.any { it.jobId == job.jobId && it.isActive })
            assertTrue("$kind: the job is not a finished download", step.completed.isEmpty())
            assertTrue("$kind: its streamed track is not saved", step.savedTracks.isEmpty())
            assertFalse("$kind: no job left the list", step.left)
        }
    }

    @Test
    fun engineRestartMidTransferEndsTheJobOnlyWhenAnAnswerShowsItDone() {
        for (kind in kinds) {
            val job = running(kind)
            // The engine restarts: its first answers lack the job, then list it queued again, then done.
            var step = Api.apply(startView(job), emptyList(), complete = false, snapshot = 1)
            assertTrue("$kind: kept while the engine restarts", step.jobs.any { it.jobId == job.jobId })
            assertTrue("$kind: not finished while the engine restarts", step.completed.isEmpty())
            assertTrue("$kind: not saved while the engine restarts", step.savedTracks.isEmpty())

            val requeued = job.copy(status = "queued")
            step = Api.apply(step.view, listOf(other, requeued), complete = true, snapshot = 2)
            assertEquals("$kind: listed queued again", "queued", step.jobs.single { it.jobId == job.jobId }.status)
            assertTrue("$kind: a queued job is not finished", step.completed.isEmpty())
            assertTrue("$kind: a queued job is not saved", step.savedTracks.isEmpty())

            val done = job.copy(status = "done")
            step = Api.apply(step.view, listOf(other, done), complete = true, snapshot = 3)
            assertEquals("$kind: done once an answer shows it", listOf(done.jobId), step.completed.map { it.jobId })
            assertEquals("$kind: its streamed track is saved", setOf(trackKey), step.savedTracks)
        }
    }

    @Test
    fun aJobThatACompleteAnswerLacksIsGoneNotDone() {
        for (kind in kinds) {
            val job = running(kind)
            val step = Api.apply(startView(job), listOf(other), complete = true, snapshot = 1)
            assertFalse("$kind: the job leaves the list", step.jobs.any { it.jobId == job.jobId })
            assertTrue("$kind: the library is read again", step.left)
            assertTrue("$kind: a job that left is not a finished download", step.completed.isEmpty())
            assertTrue("$kind: its streamed track is not saved", step.savedTracks.isEmpty())
        }
    }
}
