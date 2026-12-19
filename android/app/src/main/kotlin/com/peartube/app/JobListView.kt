package com.peartube.app

import org.json.JSONObject

/**
 * One answer of the engine's job list. [complete] is false while the engine has not opened every job store yet:
 * an engine that starts lists only the jobs it has loaded so far. An answer without the field is complete.
 */
data class JobList(val jobs: List<AcquireJob>, val complete: Boolean = true, val locked: Boolean = false) {
    companion object {
        fun from(json: JSONObject): JobList =
            JobList(AcquireJob.listFrom(json), json.optBoolean("complete", true), json.optBoolean("locked"))
    }
}

/**
 * The app's view of the engine's jobs, built from the job list answers. [active] holds the ids of the jobs that
 * ran at the last answer. [seenDone] holds the ids of the done jobs that an answer showed, or is null before the
 * first answer. [saves] are the saves of the external video page; [streaming] maps the track key of each running
 * save of a streamed track to its job id.
 */
data class JobListView(
    val jobs: List<AcquireJob> = emptyList(),
    val active: Set<String> = emptySet(),
    val seenDone: Set<String>? = null,
    val saves: ExternalSaves = ExternalSaves(),
    val streaming: Map<String, String> = emptyMap(),
) {
    /**
     * Applies the answer of job list request [snapshot]: the jobs [listed], and whether the answer is [complete].
     * A job ends only on an end state that an answer shows (done, failed, cancelled). An answer that is not
     * complete keeps each shown job that it lacks, as it was: the engine restarts or still opens that job's store,
     * and the job still runs. A job that a complete answer lacks is gone (dismissed, or dropped by the engine): it
     * leaves the list, but it is not done, so no save counts as saved for it.
     */
    fun apply(listed: List<AcquireJob>, complete: Boolean, snapshot: Long): JobListStep {
        val jobs = if (complete) {
            listed
        } else {
            val ids = listed.mapTo(HashSet()) { it.jobId }
            listed + this.jobs.filter { it.jobId !in ids }
        }
        val byId = jobs.associateBy { it.jobId }
        val doneIds = jobs.filter { it.isDone }.mapTo(HashSet()) { it.jobId }
        val completed = jobs.filter {
            it.isDone && (it.jobId in active || (seenDone != null && it.jobId !in seenDone))
        }
        val streamingLeft = LinkedHashMap<String, String>(streaming.size)
        val savedTracks = HashSet<String>()
        for ((trackKey, jobId) in streaming) {
            val job = byId[jobId]
            when {
                job == null || job.isFailed -> Unit
                job.isDone -> savedTracks.add(trackKey)
                job.isActive -> streamingLeft[trackKey] = jobId
            }
        }
        return JobListStep(
            view = JobListView(
                jobs = jobs,
                active = jobs.filter { it.isActive }.mapTo(HashSet()) { it.jobId },
                seenDone = (seenDone ?: emptySet()) + doneIds,
                saves = saves.reconcile(jobs, snapshot, complete),
                streaming = if (streamingLeft.size == streaming.size) streaming else streamingLeft,
            ),
            completed = completed,
            savedTracks = savedTracks,
            left = active.any { it !in byId },
        )
    }
}

/**
 * One applied job list answer: the next [view], the jobs that it shows done for the first time ([completed]),
 * the track keys whose streamed-track save is done ([savedTracks]), and whether a job that ran is no longer
 * listed ([left]): the library may have changed, so the app reads it again.
 */
data class JobListStep(
    val view: JobListView,
    val completed: List<AcquireJob>,
    val savedTracks: Set<String>,
    val left: Boolean,
)

/** Private, in-memory tracking. Never publish a previous channel's rows during an incomplete refresh. */
class JobSessions {
    private val parked = mutableMapOf<String, JobListView>()
    private var visible: String? = null

    fun hide(channel: String, current: JobListView) {
        val owner = visible ?: channel
        if (owner.isNotBlank() && (current.jobs.isNotEmpty() || current.streaming.isNotEmpty() || current.saves.pending)) {
            parked[owner] = current
        }
        visible = null
    }

    fun awaitingRestore(channel: String): Boolean = channel in parked

    /** The exact provisional entry follows its owner across a lock. Never settle a newer tap. */
    fun settleHidden(channel: String, key: String, request: ExternalSaveJob, job: AcquireJob?, after: Long): Boolean {
        val view = parked[channel] ?: return false
        if (view.saves.jobs[key] === request) {
            val saves = if (job == null) view.saves.requestEnded(key) else view.saves.submitted(key, job, after)
            parked[channel] = view.copy(saves = saves)
        }
        return true
    }

    fun resume(channel: String, current: JobListView): JobListView {
        val previous = visible
        if (previous != null && previous != channel) hide(previous, current)
        visible = channel
        return parked.remove(channel) ?: if (previous == null || previous == channel) current else JobListView()
    }
}
