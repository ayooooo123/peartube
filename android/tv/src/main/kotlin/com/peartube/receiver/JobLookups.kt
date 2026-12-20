package com.peartube.receiver

/**
 * Paces the lookups of the jobs that saves follow and that the job lists stopped showing ([TvSaves.unlisted]), so a
 * job that the engine does not answer for costs no lookup at each read of the job list, and many such jobs cost no
 * more than four lookups at once. One lookup of a job runs at a time. Each lookup that ends puts off the next lookup
 * of its job: by 2 s after the first lookup, and by twice that time after each next one, up to 1 min. When more jobs
 * are due than lookups can start, the jobs that the TV did not ask for yet go first, and then those that waited
 * longest.
 *
 * A job that a job list shows again, or that no save follows any more, starts over. A lookup of it that runs then
 * turns stale: [ended] tells the caller to drop its answer, and the next lookup of the job can start at once.
 *
 * [now] gives the time in milliseconds. Use it from one thread only.
 */
class JobLookups(private val now: () -> Long) {
    // running: a lookup of the job runs. stale: a job list showed the job, or no save followed it, while the lookup
    // ran. next: the time from which the next lookup can start. wait: the time by which the last lookup that ended put
    // off the next one.
    private class Pace(
        var running: Boolean = true,
        var stale: Boolean = false,
        var next: Long = 0L,
        var wait: Long = 0L,
    )

    private val paces = HashMap<String, Pace>()

    /**
     * Applies the newest job list: [unlisted] holds the jobs that saves follow and that the list does not show. Starts
     * a lookup of each of them that its pace lets start now, while fewer than four lookups run, and returns those
     * jobs. Every other job starts over, and a lookup of it that runs turns stale.
     */
    fun start(unlisted: List<String>): List<String> {
        val wanted = LinkedHashSet(unlisted)
        var running = 0
        val entries = paces.entries.iterator()
        while (entries.hasNext()) {
            val (jobId, pace) = entries.next()
            when {
                pace.running -> {
                    running++
                    if (jobId !in wanted) pace.stale = true
                }
                jobId !in wanted -> entries.remove()
            }
        }
        if (running >= MAX_LOOKUPS) return emptyList()
        val time = now()
        val due = wanted.filter { jobId -> paces[jobId].let { it == null || !it.running && time >= it.next } }
            .sortedBy { paces[it]?.next ?: Long.MIN_VALUE }
            .take(MAX_LOOKUPS - running)
        for (jobId in due) paces.getOrPut(jobId) { Pace() }.running = true
        return due
    }

    /**
     * The lookup of [jobId] that [start] started ended, with an answer or without one. Returns false when the answer is
     * stale, because a job list showed the job or no save followed it while the lookup ran: the job then starts over.
     */
    fun ended(jobId: String): Boolean {
        val pace = paces.getValue(jobId)
        if (pace.stale) {
            paces.remove(jobId)
            return false
        }
        pace.running = false
        pace.wait = if (pace.wait == 0L) FIRST_WAIT_MS else minOf(pace.wait * 2, LAST_WAIT_MS)
        pace.next = now() + pace.wait
        return true
    }

    private companion object {
        const val MAX_LOOKUPS = 4
        const val FIRST_WAIT_MS = 2_000L
        const val LAST_WAIT_MS = 60_000L
    }
}
