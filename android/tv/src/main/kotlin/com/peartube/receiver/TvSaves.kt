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

    /**
     * The job [jobId] runs. Only a job list whose request started at number [after] or later can show the job. A job
     * list can leave out a job that [listsCanLeaveOut] while it runs, for [TvSaves.LEFT_OUT_LIMIT_MS] at most:
     * [leftOutAt] is the time of the first job list that left the job out, and a list that shows the job running
     * clears it.
     */
    data class Running(
        val jobId: String,
        val after: Long,
        val listsCanLeaveOut: Boolean,
        val leftOutAt: Long? = null,
    ) : TvSave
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
 * The engine lists each job that it holds, from before it answers the save request until the user dismisses the job or
 * the engine restarts. So a job list from after the save request that leaves out the job of a save does not show how the
 * job ended: the save is [stopped], and only the library list can show its item as saved. A Soulseek job is the
 * exception: the job lists leave it out while the providers start, so its save stops only when the lists left it out
 * for [LEFT_OUT_LIMIT_MS] ([TvSave.Running.leftOutAt]). The job can still run then, and a tap on Save of a video reads
 * a job list first ([TvModel.saveExternalVideo]).
 *
 * Use it from one thread only.
 */
data class TvSaves(
    val running: Map<TvSaveItem, TvSave> = emptyMap(),
    val done: Map<TvSaveItem, Long> = emptyMap(),
    // The done jobs of the newest job list: a done job holds its item once, at the first job list that shows it done,
    // and not again after a library list decided the item.
    val doneJobs: Set<String> = emptySet(),
    // The saves whose job left the job lists without an end, with the library mark() at that time: one search follows.
    val stopped: Map<TvSaveItem, Long> = emptyMap(),
) {
    /** True while the TV follows a save: a save runs, or a done save waits for a library list. */
    val follows: Boolean get() = running.isNotEmpty() || done.isNotEmpty()

    /** True while a done save waits for a library list. */
    val awaitsLibrary: Boolean get() = done.isNotEmpty()

    /**
     * True when a done or stopped save waits for a library search that did not start yet. [mark] is the library mark()
     * now.
     */
    fun needsSearch(mark: Long): Boolean = done.values.any { it >= mark } || stopped.values.any { it >= mark }

    fun requested(item: TvSaveItem): TvSaves =
        copy(running = running + (item to TvSave.Requested), stopped = stopped - item)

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
            job.isActive -> copy(
                running = running + (item to TvSave.Running(job.jobId, nextList, job.listsCanLeaveOut)),
            )
            job.isDone -> copy(running = rest, done = done + (item to mark), doneJobs = doneJobs + job.jobId)
            else -> copy(running = rest)
        }
    }

    /**
     * Applies [list], the job list of request number [snapshot]. The caller drops a list older than one that it
     * applied, and gives only a reply that is a job list. [mark] is the library mark() now, and [now] is the time now
     * in ms (SystemClock.elapsedRealtime()). The order of the jobs in [list] changes nothing.
     *
     * A save that runs follows its job. A job list that started before the save request returned can miss the job,
     * and changes nothing. A failed or cancelled job ends the save. A done job ends the save, and its item waits for a
     * library list. A job that a later list leaves out has an unknown end: the save is stopped, unless a
     * list can leave the job out while it runs. Such a save stops only at a list from [LEFT_OUT_LIMIT_MS] or more after
     * the first list that left the job out, and a list that shows the job running starts that wait over. Other jobs
     * count for the item that their acquire id and music tags name: a running job as the save of the item when no
     * save of it runs or only its save request runs, also in the list that ends its save, and a done job as a done
     * save, once: at the first job list that shows it done.
     */
    fun jobs(list: List<AcquireJob>, snapshot: Long, mark: Long, now: Long): TvSaves {
        val nextRunning = LinkedHashMap(running)
        val nextDone = LinkedHashMap(done)
        val nextStopped = LinkedHashMap(stopped)
        val byJob = list.associateBy { it.jobId }
        val followed = HashSet<String>()
        val doneNow = HashSet<String>()
        for ((item, save) in running) {
            if (save !is TvSave.Running) continue
            followed += save.jobId
            if (snapshot < save.after) continue
            val job = byJob[save.jobId]
            when {
                job == null && save.listsCanLeaveOut -> when {
                    save.leftOutAt == null -> nextRunning[item] = save.copy(leftOutAt = now)
                    now - save.leftOutAt >= LEFT_OUT_LIMIT_MS -> {
                        nextRunning.remove(item)
                        nextStopped[item] = mark
                    }
                }
                job == null -> {
                    nextRunning.remove(item)
                    nextStopped[item] = mark
                }
                job.isDone -> {
                    nextRunning.remove(item)
                    nextDone[item] = mark
                }
                !job.isActive -> nextRunning.remove(item)
                save.leftOutAt != null -> nextRunning[item] = save.copy(leftOutAt = null)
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
                    nextRunning[item] = TvSave.Running(job.jobId, snapshot, job.listsCanLeaveOut)
                }
                job.isDone && job.jobId !in doneJobs -> nextDone[item] = mark
            }
        }
        nextStopped.keys.removeAll { it in nextRunning || it in nextDone }
        val result = TvSaves(nextRunning, nextDone, doneNow, nextStopped)
        return if (result == this) this else result
    }

    /**
     * The library list [entries] from the search with number [number] went on screen. It decides every done save whose
     * job the TV read before that search started, and every stopped save whose item it holds; the library list alone
     * shows those items from now on.
     */
    fun listed(number: Long, entries: List<Entry>): TvSaves {
        val waiting = done.filterValues { it >= number }
        val missing = stopped.filterKeys { item -> entries.none(item::matches) }
        if (waiting.size == done.size && missing.size == stopped.size) return this
        return copy(done = waiting, stopped = missing)
    }

    /**
     * The state of one item as the video page, its Save button and the player show it. [names] are the items that
     * name it, the item that a save makes first; [entries] is the library list on screen. Saved: a done save waits for
     * a library list, also while a new save runs, or the list holds the item. Saving: a save of it runs. Stopped: the
     * job of its save left the job lists without an end. Else Unsaved.
     */
    fun state(names: List<TvSaveItem>, entries: List<Entry>): ExternalSaveState = when {
        names.any { it in done } -> ExternalSaveState.Saved
        entries.any { entry -> names.any { it.matches(entry) } } -> ExternalSaveState.Saved
        names.any { it in running } -> ExternalSaveState.Saving
        names.any { it in stopped } -> ExternalSaveState.Stopped
        else -> ExternalSaveState.Unsaved
    }

    companion object {
        /**
         * How long the job lists can leave out a running Soulseek job before its save ends. The job lists do not show
         * whether the providers run, and Soulseek drops a job that ended when the user dismisses it, also between two
         * reads of the TV: the save of a job that the lists leave out this long is stopped.
         */
        const val LEFT_OUT_LIMIT_MS = 60_000L
    }
}

/**
 * True for a Soulseek job: Soulseek keeps its jobs on disk, and the engine lists them only while the Soulseek provider
 * runs, so a job list from while the providers start leaves out a Soulseek job that still runs. The other providers
 * (YouTube, SoundCloud, Rumble) keep their jobs in memory only: a restart of the providers ends those jobs.
 */
private val AcquireJob.listsCanLeaveOut: Boolean get() = plugin.equals("soulseek", ignoreCase = true)
