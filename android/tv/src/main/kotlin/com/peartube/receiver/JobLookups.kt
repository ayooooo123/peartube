package com.peartube.receiver

/**
 * Paces the lookups of the jobs that saves follow and that the job lists stopped showing ([TvSaves.unlisted]), so a
 * job that the engine does not answer for costs no lookup at each read of the job list. One lookup of a job runs at a
 * time. Each lookup that ends puts off the next lookup of its job: by 2 s after the first lookup, and by twice that
 * time after each next one, up to 1 min. A job that a job list shows again, or that no save follows any more, starts
 * over.
 *
 * [now] gives the time in milliseconds. Use it from one thread only.
 */
class JobLookups(private val now: () -> Long) {
    // running: a lookup of the job runs. next: the time from which the next lookup can start. wait: the time by which
    // the last lookup that ended put off the next one.
    private class Pace(var running: Boolean = true, var next: Long = 0L, var wait: Long = 0L)

    private val paces = HashMap<String, Pace>()

    /**
     * Starts a lookup of each job of [unlisted], the jobs that saves follow and that the newest job list does not
     * show, that its pace lets start now, and returns those jobs. Every other job starts over once no lookup of it
     * runs.
     */
    fun start(unlisted: List<String>): List<String> {
        paces.entries.removeAll { (jobId, pace) -> !pace.running && jobId !in unlisted }
        val time = now()
        return unlisted.filter { jobId ->
            val pace = paces[jobId]
            when {
                pace == null -> {
                    paces[jobId] = Pace()
                    true
                }
                pace.running || time < pace.next -> false
                else -> {
                    pace.running = true
                    true
                }
            }
        }
    }

    /** The lookup of [jobId] that [start] started ended, with an answer or without one. */
    fun ended(jobId: String) {
        val pace = paces.getValue(jobId)
        pace.running = false
        pace.wait = if (pace.wait == 0L) FIRST_WAIT_MS else minOf(pace.wait * 2, LAST_WAIT_MS)
        pace.next = now() + pace.wait
    }

    private companion object {
        const val FIRST_WAIT_MS = 2_000L
        const val LAST_WAIT_MS = 60_000L
    }
}
