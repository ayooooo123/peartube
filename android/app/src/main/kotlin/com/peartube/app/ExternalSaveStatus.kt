package com.peartube.app

import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import java.util.Locale

/**
 * What the external video page shows for one save button. Stopped: the job left the job list without an end, as after an
 * engine restart, and the library does not hold the item. The button offers Retry.
 */
enum class ExternalSaveState {
    Unsaved, Saving, Saved, Stopped;

    /** True while a tap on Save must start no save. */
    val savingOrSaved: Boolean get() = this == Saving || this == Saved
}

/** The states of the "Save video" and "Save audio" buttons on one external video page. */
data class ExternalSaveStatus(val video: ExternalSaveState, val audio: ExternalSaveState)

/** The key for one save of the page [pageId] (watch id or page URL), as video or as audio. */
fun externalSaveKey(pageId: String, audioOnly: Boolean): String =
    (if (audioOnly) "audio|" else "video|") + pageId.trim().lowercase(Locale.ROOT)

/**
 * Numbers the requests for the job list in the order they start. An answer older than one already applied
 * is stale: [accept] rejects it, so it never replaces newer job state. Use it from one thread only.
 */
class JobListOrder {
    private var started = 0L
    private var applied = 0L

    /** The number that the next request gets. */
    val next: Long get() = started + 1

    fun start(): Long = ++started

    /** True when the answer of request [snapshot] is newer than every answer applied so far. */
    fun accept(snapshot: Long): Boolean {
        if (snapshot <= applied) return false
        applied = snapshot
        return true
    }
}

/**
 * One running save. [jobId] is "" while the acquire request is in flight. Only a job list whose request
 * started at snapshot [after] or later can show the job.
 * [acquireId] is the lowercase id that the saved item gets in the library.
 */
data class ExternalSaveJob(
    val jobId: String = "",
    val after: Long = 0L,
    val acquireId: String = "",
    /** The job left the job list without an end, so only the library can show whether the item is saved. */
    val stopped: Boolean = false,
)

/**
 * A finished save. [acquireId] is the lowercase library id of the saved item. [listed] is true once the
 * library showed that id; from then on the save counts only while the library still holds the item.
 */
data class ExternalSaved(val acquireId: String, val listed: Boolean = false)

/**
 * Saves of external videos that started on the video page or in the player of the video.
 * [jobs] maps a save key to its running save. A key moves to [saved] when its job is done. The library can
 * lag behind a finished job, so a save counts as saved until the library shows its item ([library]).
 * After that it follows the library, so the Save button comes back when the item leaves it: removed here,
 * on another device, or with a new library after a settings change.
 *
 * The page cannot use the acquire id of the watch result for this: an audio save gets a different acquire
 * id (a music track id), so only the job id that the acquire request returns identifies the save.
 *
 * The caller numbers its job list requests in the order they start (snapshot 1, 2, …). A list from a
 * request that started before the acquire request returned may not show the job yet, so it never changes
 * that save.
 */
data class ExternalSaves(
    val jobs: Map<String, ExternalSaveJob> = emptyMap(),
    val saved: Map<String, ExternalSaved> = emptyMap(),
    /** Keys whose finished save the library has shown at some time. A new save of the key keeps it. */
    val listedKeys: Set<String> = emptySet(),
) {
    val pending: Boolean get() = jobs.values.any { !it.stopped }

    /** True while a finished or stopped save waits for the library to show its item. */
    val unlisted: Boolean
        get() = saved.values.any { !it.listed && it.acquireId.isNotEmpty() } ||
            jobs.values.any { it.stopped && it.acquireId.isNotEmpty() }

    /** The state of [key]. [libraryIds] holds the lowercase ids of the library items. */
    fun state(key: String, libraryIds: Set<String>): ExternalSaveState {
        val done = saved[key]
        return when {
            done != null -> if (done.listed && done.acquireId !in libraryIds) {
                ExternalSaveState.Unsaved
            } else {
                ExternalSaveState.Saved
            }
            jobs[key]?.stopped == true -> ExternalSaveState.Stopped
            key in jobs -> ExternalSaveState.Saving
            else -> ExternalSaveState.Unsaved
        }
    }

    fun requested(key: String): ExternalSaves = copy(jobs = jobs + (key to ExternalSaveJob()), saved = saved - key)

    /** Binds [key] to [job]. [after] is the number of the next job list request that starts. */
    fun submitted(key: String, job: AcquireJob, after: Long): ExternalSaves = when {
        job.isActive -> copy(jobs = jobs + (key to ExternalSaveJob(job.jobId, after, acquireId = libraryId(job))))
        job.isDone -> copy(jobs = jobs - key, saved = saved + (key to ExternalSaved(libraryId(job))))
        else -> copy(jobs = jobs - key)
    }

    /** True when the library has shown a finished save of [key], also before a later new save of it. */
    fun listed(key: String): Boolean = key in listedKeys

    /** Marks the finished and stopped saves whose item the library shows. [libraryIds] holds lowercase ids. */
    fun library(libraryIds: Set<String>): ExternalSaves {
        val shown = saved.filterValues { !it.listed && it.acquireId in libraryIds } +
            jobs.filterValues { it.stopped && it.acquireId in libraryIds }.mapValues { ExternalSaved(it.value.acquireId) }
        if (shown.isEmpty()) return this
        return copy(
            jobs = jobs - shown.keys,
            saved = saved + shown.mapValues { it.value.copy(listed = true) },
            listedKeys = listedKeys + shown.keys,
        )
    }

    /** Drops [key] when its acquire request ended without a job (an error or a cancelled request). */
    fun requestEnded(key: String): ExternalSaves = if (jobs[key]?.jobId == "") copy(jobs = jobs - key) else this

    /**
     * Applies the job list of request [snapshot]. A job that this list does not show is stopped until a list
     * shows it again or the library shows its item. A failed or cancelled job drops its key, so the button
     * comes back.
     */
    fun reconcile(listed: List<AcquireJob>, snapshot: Long): ExternalSaves {
        if (jobs.isEmpty()) return this
        val byId = listed.associateBy { it.jobId }
        val left = LinkedHashMap<String, ExternalSaveJob>(jobs.size)
        val done = HashMap<String, ExternalSaved>()
        for ((key, save) in jobs) {
            if (save.jobId.isEmpty() || snapshot < save.after) {
                left[key] = save
                continue
            }
            val job = byId[save.jobId]
            when {
                job == null -> left[key] = save.copy(stopped = true)
                job.isActive -> left[key] = save.copy(stopped = false)
                job.isDone -> done[key] = ExternalSaved(libraryId(job).ifEmpty { save.acquireId })
            }
        }
        val next = copy(jobs = left, saved = saved + done)
        return if (next == this) this else next
    }

    private fun libraryId(job: AcquireJob): String = job.id.trim().lowercase(Locale.ROOT)
}

/**
 * Calls [recheck] every 30 s for 10 minutes after the set of [stopped] saves changes, while it is not empty: the job
 * list or the library can still show how such a save ended.
 */
suspend fun recheckWhileStopped(stopped: Flow<Set<Any>>, recheck: () -> Unit) =
    stopped.distinctUntilChanged().collectLatest {
        if (it.isNotEmpty()) {
            repeat(20) {
                delay(30_000L)
                recheck()
            }
        }
    }

/**
 * The save states for the page of [watch]. [pageId] is the id that the save call used for its key.
 * [libraryIds] and [activeAcquireIds] hold lowercase acquire ids. They cover a video that is already in the
 * library or that another screen is saving.
 *
 * `watch.inLibrary` comes from the relay when the page loaded, and it also matches an item by title, so an
 * audio copy of this video sets it too. Once the library has shown a save of this page, the live
 * [libraryIds] decide alone: the flag can be out of date, or it can come from that audio copy.
 */
fun externalSaveStatus(
    watch: DiscoverWatchResult,
    pageId: String,
    saves: ExternalSaves,
    libraryIds: Set<String>,
    activeAcquireIds: Set<String>,
): ExternalSaveStatus {
    val acquireId = watch.acquireId.trim().lowercase(Locale.ROOT)
    val videoKey = externalSaveKey(pageId, audioOnly = false)
    val audioKey = externalSaveKey(pageId, audioOnly = true)
    val tracked = saves.state(videoKey, libraryIds)
    val live = saves.listed(videoKey) || saves.listed(audioKey)
    val video = when {
        tracked == ExternalSaveState.Saved || (watch.inLibrary && !live) ||
            (acquireId.isNotEmpty() && acquireId in libraryIds) -> ExternalSaveState.Saved
        tracked == ExternalSaveState.Saving ||
            (acquireId.isNotEmpty() && acquireId in activeAcquireIds) -> ExternalSaveState.Saving
        else -> tracked
    }
    return ExternalSaveStatus(video = video, audio = saves.state(audioKey, libraryIds))
}
