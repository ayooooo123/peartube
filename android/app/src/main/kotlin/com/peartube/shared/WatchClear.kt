package com.peartube.shared

import android.util.AtomicFile
import android.util.Log
import com.peartube.app.WatchProgress
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File

/**
 * Which watched rows a "Clear History" removes on this device. The engine decides, with its rule for wrong clocks: its
 * [Answer] comes with each sync and is not stored here. Never build an answer from the time another device sent.
 */
class WatchClear {
    /** A row goes when its time is at or before [limit], or is one of [times]. */
    data class Answer(val limit: Long = 0L, val times: Set<Long> = emptySet()) {
        fun drops(time: Long): Boolean = (limit > 0L && time <= limit) || time in times
    }

    @Volatile var answer = Answer()
        private set
    private var finished = Answer()

    /** Titles whose row was removed; their watched marks have no time, so they go with the row. */
    private val dropped = HashSet<String>()

    /** True while the files of this device may still hold rows that [next] removes. */
    @Synchronized fun follow(next: Answer): Boolean {
        answer = next
        return next != finished || dropped.isNotEmpty()
    }

    /** The files hold no row that [done] removes, and the marks of [titles] are gone. */
    @Synchronized fun finish(done: Answer, titles: Set<String>) {
        finished = done
        dropped -= titles
    }

    /** The titles to remove marks for: a row of them went, and none is in [kept]. */
    @Synchronized fun droppedTitles(kept: Set<String>): Set<String> {
        dropped -= kept
        return dropped.toSet()
    }

    /** The time to send for a clear made now. [newest] is the newest row on screen: its clock can be ahead of this one. */
    fun next(now: Long, newest: Long): Long = maxOf(now, newest, answer.limit + 1)

    /** The time of a row watched now: after the clear, and at most a minute ahead of this clock. */
    fun stamp(now: Long): Long = answer.limit.let { if (now > it) now else minOf(it + 1, now + 60_000L) }

    fun rows(history: Map<String, WatchProgress>): Map<String, WatchProgress> = answer.let { clear ->
        if (history.values.none { clear.drops(it.updatedAt) }) return history
        history.filter { (key, row) -> !clear.drops(row.updatedAt).also { if (it) drop(key) } }
    }

    fun recents(items: List<RecentWatchEntry>): List<RecentWatchEntry> = items(items, { it.watchedAtMs }) { listOf(it.id, it.entryKey) }

    fun <T> items(items: List<T>, time: (T) -> Long, titles: (T) -> List<String>): List<T> = answer.let { clear ->
        if (items.none { clear.drops(time(it)) }) return items
        items.filter { item -> !clear.drops(time(item)).also { if (it) drop(*titles(item).toTypedArray()) } }
    }

    @Synchronized private fun drop(vararg titles: String) {
        titles.filterTo(dropped) { it.isNotBlank() }
    }

    /**
     * Removes the rows from a plain file and from the copies beside it (temp, backup, set aside as damaged). [rows]
     * finds them in the JSON: an object of rows by title, or a list. A file that is not JSON goes when it is no newer
     * than the clear. True once no readable row is left that must go. Call where [file] is written.
     */
    fun cutFile(file: File, rows: (Any) -> Any? = { it }): Boolean {
        val copies = file.parentFile?.listFiles { f -> f.name.startsWith("${file.name}.") }.orEmpty().toList()
        return (listOf(file) + copies).map { copy -> !copy.isFile || cutOne(copy, rows) }.all { it }.also {
            if (!it) Log.w("PearTube", "A cleared state file could not be changed. The next sync tries again.")
        }
    }

    private fun cutOne(file: File, rows: (Any) -> Any?): Boolean {
        val bytes = runCatching { AtomicFile(file).readFully() }.getOrNull() ?: return false
        val json = runCatching { JSONTokener(String(bytes, Charsets.UTF_8)).nextValue() }.getOrNull()
            ?.takeIf { it is JSONObject || it is JSONArray }
            ?: return file.lastModified() > answer.limit || file.delete()
        val cut = when (val found = rows(json)) {
            is JSONObject -> cutRows(found)
            is JSONArray -> cutItems(found)
            else -> false
        }
        if (!cut) return true
        val text = json.toString()
        return runCatching {
            val tmp = File(file.parentFile, "cut-${file.name}")
            tmp.writeText(text)
            tmp.renameTo(file) && file.readText() == text
        }.getOrDefault(false)
    }

    private fun cutRows(rows: JSONObject): Boolean {
        val clear = answer
        val gone = rows.keys().asSequence()
            .filter { key -> rows.optJSONObject(key)?.let { clear.drops(it.optLong("updatedAt")) } == true }.toList()
        for (key in gone) rows.remove(key)
        drop(*gone.toTypedArray())
        return gone.isNotEmpty()
    }

    private fun cutItems(items: JSONArray): Boolean {
        val clear = answer
        var cut = false
        for (i in items.length() - 1 downTo 0) {
            val item = items.optJSONObject(i) ?: continue
            if (!clear.drops(item.optLong("watchedAtMs"))) continue
            drop(item.optString("id"), item.optString("entryKey"))
            items.remove(i)
            cut = true
        }
        return cut
    }

    companion object {
        /** The engine's answer in an account state or merge plan. */
        fun answer(json: JSONObject): Answer {
            val times = json.optJSONArray("watchClearedTimes")
            return Answer(
                limit = json.optLong("watchClearedAt").coerceAtLeast(0L),
                times = if (times == null) emptySet() else (0 until times.length()).mapTo(HashSet()) { times.optLong(it) },
            )
        }
    }
}
