package com.peartube.receiver

import com.peartube.app.AcquireJob
import com.peartube.app.Entry
import com.peartube.app.ExternalSaveState
import java.util.Locale

/**
 * One library item that a save makes: the acquire id that the save sends, which the engine gives the item, and the
 * kind of the save. An audio copy of a video can have the acquire id of the video, so the kind tells them apart: an
 * audio item has music tags.
 */
data class TvSaveItem(val acquireId: String, val audio: Boolean) {
    /** True when the library item [entry] is this item. */
    fun matches(entry: Entry): Boolean = (entry.music != null) == audio && entry.id.equals(acquireId, ignoreCase = true)

    companion object {
        /** The item of a save that sends [acquireId]. The item holds the id in lowercase. */
        fun of(acquireId: String, audio: Boolean) = TvSaveItem(acquireId.trim().lowercase(Locale.ROOT), audio)
    }
}

/** A save of one item that runs. */
sealed interface TvSave {
    /** The save request runs and has no job yet. */
    data object Requested : TvSave

    /** The job [jobId] runs. Only a job list whose request started at number [after] or later can show the job. */
    data class Running(val jobId: String, val after: Long) : TvSave
}

/**
 * The saves of Discover videos that the TV follows: the saves of this TV, from their save request on, and the jobs
 * that the job lists of the engine show, also jobs from before a restart or from another device. The video page, its
 * Save buttons and the player all show [state], so a tap on Save starts no save while a save of the item runs, while
 * a done save waits for a fresh library list, or while the library list holds the item.
 *
 * [running] holds the save of each item that runs, and [done] the done saves that wait for a library list. One item
 * can be in both: after the user removed the item and saved it again, a job list can show the old done job and the new
 * job, in any order, because the engine lists a done job until it forgets it.
 *
 * A done save waits because the engine puts the item in its library before it marks the job done, but the library
 * list on screen can be older than the job, and the user can remove the item. The value in [done] is the library
 * mark() when the TV read the done job: only a library list from a search that started after it shows whether the
 * item is there. That list decides the done save ([listed]), and from then on the library list alone decides, so the
 * Save button comes back when the item leaves the library.
 *
 * A job list that does not show a job that a save follows ends nothing alone: the TV asks the engine for the job
 * ([unlisted]) and applies the answer on its own ([answered]). The engine holds a job from before it answers the save
 * request until the user dismisses the job, so a job that it does not hold is done or dismissed, and its item waits
 * for a library list like a done save.
 *
 * Use it from one thread only.
 */
data class TvSaves(
    val running: Map<TvSaveItem, TvSave> = emptyMap(),
    val done: Map<TvSaveItem, Long> = emptyMap(),
    // The done jobs of the newest job list and of the answers since: a done job holds its item once, at the first job
    // list or answer that shows it done, and not again after a library list decided the item.
    val doneJobs: Set<String> = emptySet(),
) {
    /** True while the TV follows a save: a save runs, or a done save waits for a library list. */
    val follows: Boolean get() = running.isNotEmpty() || done.isNotEmpty()

    /** True while a done save waits for a library list. */
    val awaitsLibrary: Boolean get() = done.isNotEmpty()

    /** True when a done save waits for a library search that did not start yet. [mark] is the library mark() now. */
    fun needsSearch(mark: Long): Boolean = done.values.any { it >= mark }

    fun requested(item: TvSaveItem): TvSaves = copy(running = running + (item to TvSave.Requested))

    /**
     * Drops the save of [item] when its save request ended without a job: an error, or a cancel. A job that a job list
     * showed for the item while the request ran stays.
     */
    fun requestEnded(item: TvSaveItem): TvSaves =
        if (running[item] == TvSave.Requested) copy(running = running - item) else this

    /**
     * The save request of [item] returned [job]. [nextList] is the number of the next job list request that starts,
     * and [mark] is the library mark() now. A job list can show another job of the item while the request runs: the
     * save then goes on with that job, unless [job] runs.
     */
    fun submitted(item: TvSaveItem, job: AcquireJob, nextList: Long, mark: Long): TvSaves {
        val current = running[item] as? TvSave.Running
        val rest = if (current != null && current.jobId != job.jobId) running else running - item
        return when {
            job.isActive && current?.jobId == job.jobId -> this
            job.isActive -> copy(running = running + (item to TvSave.Running(job.jobId, nextList)))
            job.isDone -> copy(running = rest, done = done + (item to mark), doneJobs = doneJobs + job.jobId)
            else -> copy(running = rest)
        }
    }

    /**
     * The jobs that saves follow and that [list], the job list of request number [snapshot], does not show. The caller
     * asks the engine for them, at the pace that [JobLookups] sets, and gives each answer to [answered] unless a newer
     * job list made it stale.
     */
    fun unlisted(list: List<AcquireJob>, snapshot: Long): List<String> {
        if (running.isEmpty()) return emptyList()
        val listed = list.mapTo(HashSet()) { it.jobId }
        return running.values.filterIsInstance<TvSave.Running>()
            .filter { snapshot >= it.after && it.jobId !in listed }
            .map { it.jobId }
    }

    /**
     * Applies [list], the job list of request number [snapshot]. The caller drops a list older than one that it
     * applied. [mark] is the library mark() now. The order of the jobs in [list] changes nothing.
     *
     * A save that runs follows its job. A job list that started before the save request returned can miss the job,
     * and changes nothing. A job that the list does not show changes nothing: only the answer of the engine for it can
     * end the save ([answered]). A failed or cancelled job ends the save. A done job ends the save, and its item waits
     * for a library list. Other jobs count for the item that their acquire id and music tags name: a running job as
     * the save of the item when no save of it runs or only its save request runs, and a done job as a done save,
     * once: at the first job list that shows it done.
     */
    fun jobs(list: List<AcquireJob>, snapshot: Long, mark: Long): TvSaves {
        val nextRunning = LinkedHashMap(running)
        val nextDone = LinkedHashMap(done)
        val byJob = list.associateBy { it.jobId }
        val followed = HashSet<String>()
        val doneNow = HashSet<String>()
        for ((item, save) in running) {
            if (save !is TvSave.Running) continue
            followed += save.jobId
            if (snapshot < save.after) continue
            val job = byJob[save.jobId] ?: continue
            when {
                job.isDone -> {
                    nextRunning.remove(item)
                    nextDone[item] = mark
                }
                !job.isActive -> nextRunning.remove(item)
            }
        }
        for (job in list) {
            if (job.isDone) doneNow += job.jobId
            if (job.jobId in followed) continue
            val id = job.id.trim()
            if (id.isEmpty()) continue
            val item = TvSaveItem.of(id, audio = job.music != null)
            when {
                // A job list can show the job of a save request that still runs: the save follows that job, so it
                // goes on when the request fails.
                job.isActive -> if (nextRunning[item].let { it == null || it == TvSave.Requested }) {
                    nextRunning[item] = TvSave.Running(job.jobId, snapshot)
                }
                job.isDone && job.jobId !in doneJobs -> nextDone[item] = mark
            }
        }
        val result = TvSaves(nextRunning, nextDone, doneNow)
        return if (result == this) this else result
    }

    /**
     * Applies the answer of the engine for job [jobId] of [unlisted]: [job], or null when the engine holds no such
     * job. [mark] is the library mark() now. The caller drops an answer that a newer job list made stale. When no save
     * follows [jobId] any more, the answer changes nothing. A running job changes nothing. A failed or cancelled job
     * ends the save. A done job, or a job that the engine does not hold, ends the save, and its item waits for a
     * library list.
     */
    fun answered(jobId: String, job: AcquireJob?, mark: Long): TvSaves {
        val item = running.entries.firstOrNull { (it.value as? TvSave.Running)?.jobId == jobId }?.key ?: return this
        return when {
            // A later job list can show the done job: it holds the item only once.
            job == null || job.isDone -> copy(
                running = running - item,
                done = done + (item to mark),
                doneJobs = if (job == null) doneJobs else doneJobs + jobId,
            )
            job.isActive -> this
            else -> copy(running = running - item)
        }
    }

    /**
     * The library list from the search with number [number] went on screen. It decides every done save whose job the
     * TV read before that search started; the library list alone shows those items from now on.
     */
    fun listed(number: Long): TvSaves {
        if (done.values.none { it < number }) return this
        return copy(done = done.filterValues { it >= number })
    }

    /**
     * The state of one item as the video page, its Save button and the player show it. [names] are the items that
     * name it, the item that a save makes first; [entries] is the library list on screen. Saved: a done save waits for
     * a library list, also while a new save runs, or the list holds the item. Saving: a save of it runs. Else Unsaved.
     */
    fun state(names: List<TvSaveItem>, entries: List<Entry>): ExternalSaveState = when {
        names.any { it in done } -> ExternalSaveState.Saved
        entries.any { entry -> names.any { it.matches(entry) } } -> ExternalSaveState.Saved
        names.any { it in running } -> ExternalSaveState.Saving
        else -> ExternalSaveState.Unsaved
    }
}
