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

/** What the TV knows about the newest save of one item. */
sealed interface TvSave {
    /** The save request runs and has no job yet. */
    data object Requested : TvSave

    /**
     * The job [jobId] runs. Only a job list whose request started at number [after] or later can show the job.
     * [seen] is true once such a list showed it running.
     */
    data class Running(val jobId: String, val after: Long, val seen: Boolean) : TvSave

    /**
     * The job is done. The engine puts the item in its library before it marks the job done, but the library list on
     * screen can be older than the job, and the user can remove the item. Only a library list from a search that
     * started after [after], the library mark() when the TV read the done job, shows whether the item is there.
     */
    data class Done(val after: Long) : TvSave
}

/**
 * The saves of Discover videos that the TV follows: the saves of this TV, from their save request on, and the jobs
 * that the job lists of the engine show, also jobs from before a restart or from another device. The video page, its
 * Save buttons and the player all show [state], so a tap on Save starts no save while a save of the item runs, while
 * a done save waits for a fresh library list, or while the library list holds the item.
 *
 * A save leaves when its job fails, or when a fresh library list decides it ([listed]). From then on the library list
 * alone decides, so the Save button comes back when the item leaves the library.
 *
 * Use it from one thread only.
 */
data class TvSaves(
    val items: Map<TvSaveItem, TvSave> = emptyMap(),
    // The done jobs of the newest job list: a done job holds its item once, at the first job list that shows it done,
    // and not again after a library list decided the item.
    val doneJobs: Set<String> = emptySet(),
) {
    /** True while a done save waits for a library list. */
    val awaitsLibrary: Boolean get() = items.values.any { it is TvSave.Done }

    /** True when a done save waits for a library search that did not start yet. [mark] is the library mark() now. */
    fun needsSearch(mark: Long): Boolean = items.values.any { it is TvSave.Done && it.after >= mark }

    fun requested(item: TvSaveItem): TvSaves = copy(items = items + (item to TvSave.Requested))

    /** Drops [item] when its save request ended without a job: an error, or a cancel. */
    fun requestEnded(item: TvSaveItem): TvSaves =
        if (items[item] == TvSave.Requested) copy(items = items - item) else this

    /**
     * The save request of [item] returned [job]. [nextList] is the number of the next job list request that starts,
     * and [mark] is the library mark() now.
     */
    fun submitted(item: TvSaveItem, job: AcquireJob, nextList: Long, mark: Long): TvSaves = when {
        job.isActive -> copy(items = items + (item to TvSave.Running(job.jobId, nextList, seen = false)))
        job.isDone -> copy(items = items + (item to TvSave.Done(mark)), doneJobs = doneJobs + job.jobId)
        else -> copy(items = items - item)
    }

    /**
     * Applies [list], the job list of request number [snapshot]. The caller drops a list older than one that it
     * applied. [mark] is the library mark() now.
     *
     * A save follows its job. A job list that started before the save request returned can miss the job, and changes
     * nothing. A failed or cancelled job drops the save. A done job, or a job that left the list after a list showed
     * it running, waits for a library list. Other jobs count for the item that their acquire id and music tags name,
     * when that item has no save: a running job as a save that runs, and a done job as a done save that waits for a
     * library list, once: at the first job list that shows it done.
     */
    fun jobs(list: List<AcquireJob>, snapshot: Long, mark: Long): TvSaves {
        val next = LinkedHashMap(items)
        val byJob = list.associateBy { it.jobId }
        val followed = HashSet<String>()
        for ((item, save) in items) {
            if (save !is TvSave.Running) continue
            followed += save.jobId
            if (snapshot < save.after) continue
            val job = byJob[save.jobId]
            when {
                job == null -> if (save.seen) next[item] = TvSave.Done(mark)
                job.isActive -> if (!save.seen) next[item] = save.copy(seen = true)
                job.isDone -> next[item] = TvSave.Done(mark)
                else -> next.remove(item)
            }
        }
        val done = HashSet<String>()
        for (job in list) {
            if (job.isDone) done += job.jobId
            if (job.jobId in followed) continue
            val id = job.id.trim()
            if (id.isEmpty()) continue
            val item = TvSaveItem.of(id, audio = job.music != null)
            if (next[item] != null) continue
            when {
                job.isActive -> next[item] = TvSave.Running(job.jobId, snapshot, seen = true)
                job.isDone && job.jobId !in doneJobs -> next[item] = TvSave.Done(mark)
            }
        }
        val result = TvSaves(next, done)
        return if (result == this) this else result
    }

    /**
     * The library list from the search with number [number] went on screen. It decides every done save whose job the
     * TV read before that search started; the library list alone shows those items from now on.
     */
    fun listed(number: Long): TvSaves {
        if (items.values.none { it is TvSave.Done && it.after < number }) return this
        return copy(items = items.filterValues { it !is TvSave.Done || it.after >= number })
    }

    /**
     * The state of one item as the video page, its Save button and the player show it. [names] are the items that
     * name it, the item that a save makes first; [entries] is the library list on screen. Saved: a done save waits for
     * a library list, or the list holds the item. Saving: a save of it runs. Else Unsaved.
     */
    fun state(names: List<TvSaveItem>, entries: List<Entry>): ExternalSaveState {
        var running = false
        for (name in names) {
            when (items[name]) {
                is TvSave.Done -> return ExternalSaveState.Saved
                null -> Unit
                else -> running = true
            }
        }
        return when {
            entries.any { entry -> names.any { it.matches(entry) } } -> ExternalSaveState.Saved
            running -> ExternalSaveState.Saving
            else -> ExternalSaveState.Unsaved
        }
    }
}
