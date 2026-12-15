package com.peartube.app

import java.util.Locale

/** What the external video page shows for one save button. */
enum class ExternalSaveState { Unsaved, Saving, Saved }

/** The states of the "Save video" and "Save audio" buttons on one external video page. */
data class ExternalSaveStatus(val video: ExternalSaveState, val audio: ExternalSaveState)

/** The key for one save of the page [pageId] (watch id or page URL), as video or as audio. */
fun externalSaveKey(pageId: String, audioOnly: Boolean): String =
    (if (audioOnly) "audio|" else "video|") + pageId.trim().lowercase(Locale.ROOT)

/**
 * Saves that started on an external video page. [jobs] maps a save key to its acquire job id, or to "" while
 * the acquire request is in flight. A key moves to [saved] when its job is done.
 *
 * The page cannot use the acquire id of the watch result for this: an audio save gets a different acquire
 * id (a music track id), so only the job id that the acquire request returns identifies the save.
 */
data class ExternalSaves(
    val jobs: Map<String, String> = emptyMap(),
    val saved: Set<String> = emptySet(),
) {
    val pending: Boolean get() = jobs.isNotEmpty()

    fun state(key: String): ExternalSaveState = when (key) {
        in saved -> ExternalSaveState.Saved
        in jobs -> ExternalSaveState.Saving
        else -> ExternalSaveState.Unsaved
    }

    fun requested(key: String): ExternalSaves = copy(jobs = jobs + (key to ""), saved = saved - key)

    fun submitted(key: String, job: AcquireJob): ExternalSaves = when {
        job.isActive -> copy(jobs = jobs + (key to job.jobId))
        job.isDone -> copy(jobs = jobs - key, saved = saved + key)
        else -> copy(jobs = jobs - key)
    }

    /** Drops [key] when its acquire request ended without a job (an error or a cancelled request). */
    fun requestEnded(key: String): ExternalSaves = if (jobs[key] == "") copy(jobs = jobs - key) else this

    /**
     * Applies a fresh job list. A job that is gone from [listed] but was active in the list before
     * ([vanishedDone]) counts as done. A failed or cancelled job drops its key, so the button comes back.
     */
    fun reconcile(listed: List<AcquireJob>, vanishedDone: Set<String>): ExternalSaves {
        if (jobs.isEmpty()) return this
        val byId = listed.associateBy { it.jobId }
        val left = LinkedHashMap<String, String>(jobs.size)
        val done = HashSet<String>()
        for ((key, jobId) in jobs) {
            val job = byId[jobId]
            when {
                jobId.isEmpty() -> left[key] = jobId
                job == null -> if (jobId in vanishedDone) done += key else left[key] = jobId
                job.isActive -> left[key] = jobId
                job.isDone -> done += key
            }
        }
        if (left.size == jobs.size) return this
        return ExternalSaves(left, saved + done)
    }
}

/**
 * The save states for the page of [watch]. [pageId] is the id that the save call used for its key.
 * [libraryIds] and [activeAcquireIds] hold lowercase acquire ids. They cover a video that is already in the
 * library or that another screen is saving.
 */
fun externalSaveStatus(
    watch: DiscoverWatchResult,
    pageId: String,
    saves: ExternalSaves,
    libraryIds: Set<String>,
    activeAcquireIds: Set<String>,
): ExternalSaveStatus {
    val acquireId = watch.acquireId.trim().lowercase(Locale.ROOT)
    val tracked = saves.state(externalSaveKey(pageId, audioOnly = false))
    val video = when {
        tracked == ExternalSaveState.Saved || watch.inLibrary ||
            (acquireId.isNotEmpty() && acquireId in libraryIds) -> ExternalSaveState.Saved
        tracked == ExternalSaveState.Saving ||
            (acquireId.isNotEmpty() && acquireId in activeAcquireIds) -> ExternalSaveState.Saving
        else -> ExternalSaveState.Unsaved
    }
    return ExternalSaveStatus(video = video, audio = saves.state(externalSaveKey(pageId, audioOnly = true)))
}
