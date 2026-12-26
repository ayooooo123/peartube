package com.peartube.shared

import android.util.AtomicFile
import android.util.Log
import com.peartube.app.WatchProgress
import java.io.File

/** A value and whether it covers all that the sealed file holds: [whole] is false while that file does not open. */
class SealedSnapshot<out T>(val value: T, val whole: Boolean)

/**
 * One sealed state file that is never replaced while it does not open (a key store error, or damaged bytes). Until it
 * opens, new values are sealed in a second file beside it, or stay in memory when nothing can be sealed. The next
 * [load] or [save] that opens the file merges them in. What [keep] leaves out, null for all of it, is never returned or
 * written again.
 */
class SealedFile<T : Any>(
    file: File,
    private val seal: (T) -> ByteArray,
    private val open: (ByteArray) -> T?,
    private val merge: (older: T, newer: T) -> T,
    private val keep: (T) -> T? = { it },
) {
    private class Read<T>(val value: T?, val blocked: Boolean, val cut: Boolean = false)

    private val main = AtomicFile(file)
    private val later = AtomicFile(File(file.parentFile, "${file.name}.later"))
    private var waiting: T? = null
    private var warned = false

    @Synchronized fun load(): SealedSnapshot<T?> {
        val old = read(main)
        val new = read(later)
        val whole = !old.blocked && !new.blocked
        waiting = waiting?.let(keep)
        val value = listOfNotNull(old.value, new.value, waiting).reduceOrNull(merge)
        if (value == null) {
            if (old.cut) main.delete()
            if (new.cut) later.delete()
        } else if (old.cut || new.cut || whole && (new.value != null || waiting != null)) {
            save(value, whole)
        }
        return SealedSnapshot(value, whole)
    }

    /**
     * True once [value] is sealed on disk. With [whole] it replaces the file: the caller loaded all of it. Otherwise it
     * is merged with what the file holds.
     */
    @Synchronized fun save(value: T, whole: Boolean): Boolean {
        val old = if (whole) Read<T>(null, false) else read(main)
        val new = if (whole) Read<T>(null, false) else read(later)
        val parts = if (whole) listOf(value) else listOfNotNull(old.value, new.value, waiting, value)
        val next = keep(parts.reduce(merge)) ?: return true
        val saved = if (old.blocked) !new.blocked && write(later, next) else write(main, next)
        waiting = if (saved) null else next
        if (saved && !old.blocked && !new.blocked) later.delete()
        return saved
    }

    /** True once both files are gone. */
    @Synchronized fun delete(): Boolean {
        main.delete()
        later.delete()
        waiting = null
        return !main.baseFile.exists() && !later.baseFile.exists()
    }

    /**
     * Writes the files again without what [keep] leaves out now. A file that does not open goes when it is no newer
     * than [limit]; a newer one stays, and is cut when it opens. True once no file that opens holds a row to cut.
     */
    @Synchronized fun removeCut(limit: Long): Boolean {
        for (file in listOf(main, later)) if (read(file).blocked && file.baseFile.lastModified() <= limit) file.delete()
        load()
        return !read(main).cut && !read(later).cut
    }

    private fun read(file: AtomicFile): Read<T> {
        val stored = runCatching { open(file.readFully()) }.getOrNull()
        val blocked = stored == null && file.baseFile.isFile
        if (blocked && !warned) {
            warned = true
            Log.w("PearTube", "A sealed state file does not open. It is kept, and new entries are stored beside it.")
        }
        val value = stored?.let(keep)
        return Read(value, blocked, cut = stored != value)
    }

    private fun write(file: AtomicFile, value: T): Boolean = runCatching {
        val bytes = seal(value)
        file.baseFile.parentFile?.mkdirs()
        val stream = file.startWrite()
        try {
            stream.write(bytes)
        } catch (e: Exception) {
            file.failWrite(stream)
            throw e
        }
        file.finishWrite(stream)
        // finishWrite only logs a failed rename, so read the file back.
        file.readFully().contentEquals(bytes)
    }.getOrDefault(false)

    companion object {
        /** Removes the marks of [titles]. False while the file does not open or cannot be written. */
        fun removeMarks(file: SealedFile<Map<String, Long>>, titles: Set<String>): Boolean {
            if (titles.isEmpty()) return true
            val disk = file.load()
            val marks = disk.value.orEmpty()
            val left = marks - titles
            return disk.whole && when (left.size) {
                marks.size -> true
                0 -> file.delete()
                else -> file.save(left, whole = true)
            }
        }

        fun watchHistory(dir: File, clear: WatchClear) = personal(
            File(dir, SealedPersonalBlob.WATCH_HISTORY_FILE),
            SealedPersonalBlob::encodeWatchHistory,
            SealedPersonalBlob::decodeWatchHistory,
            { older: Map<String, WatchProgress>, newer -> SealedPersonalBlob.mergeWatchHistory(older, newer) },
        ) { rows -> clear.rows(rows).takeIf { it.isNotEmpty() || rows.isEmpty() } }

        fun recentWatches(dir: File, clear: WatchClear) = personal(
            File(dir, SealedPersonalBlob.RECENT_WATCHES_FILE),
            RecentWatchStoreLogic::toJsonString,
            RecentWatchStoreLogic::fromJsonString,
            { older, newer -> SealedPersonalBlob.mergeRecentWatches(older, newer) },
        ) { items -> clear.recents(items).takeIf { it.isNotEmpty() || items.isEmpty() } }

        fun furthest(dir: File) = SealedFile<Map<String, Long>>(
            File(dir, SealedFurthest.FILE_NAME),
            { SealedFurthest.seal(it, SealedFurthest.keystoreKey()) },
            { SealedFurthest.open(it, SealedFurthest.keystoreKey()) },
            SealedFurthest::merge,
        )

        /** A file of JSON text sealed under the key of [SealedPersonalBlob]. */
        fun <T : Any> personal(
            file: File,
            encode: (T) -> String,
            decode: (String) -> T,
            merge: (T, T) -> T,
            keep: (T) -> T? = { it },
        ) = SealedFile(
            file,
            { SealedPersonalBlob.sealString(encode(it), SealedPersonalBlob.keystoreKey()) },
            { bytes -> SealedPersonalBlob.openString(bytes, SealedPersonalBlob.keystoreKey())?.let(decode) },
            merge,
            keep,
        )
    }
}

/** A plain state file as it was read: [Damaged] when some or all of it did not parse, [Unreadable] when no bytes came. */
class PlainRead<out T>(val value: T, private val state: State) {
    enum class State { Whole, Damaged, Unreadable }

    /** Call once [value] is safe elsewhere. A damaged file is renamed, and an unreadable one stays for the next try. */
    fun retire(file: AtomicFile) {
        when (state) {
            State.Whole -> file.delete()
            State.Damaged -> setAside(file.baseFile)
            State.Unreadable -> {}
        }
    }

    companion object {
        /** [parse] calls its argument once for each entry that it cannot read. */
        fun <T> of(file: AtomicFile, empty: T, parse: (text: String, bad: () -> Unit) -> T): PlainRead<T> {
            val text = try {
                String(file.readFully(), Charsets.UTF_8)
            } catch (_: Exception) {
                return PlainRead(empty, if (file.baseFile.exists()) State.Unreadable else State.Whole)
            }
            if (text.isBlank()) return PlainRead(empty, State.Whole)
            var damaged = false
            val value = runCatching { parse(text) { damaged = true } }.getOrElse {
                damaged = true
                empty
            }
            return PlainRead(value, if (damaged) State.Damaged else State.Whole)
        }

        fun setAside(file: File) {
            if (file.renameTo(File(file.parentFile, "${file.name}.corrupt-${System.currentTimeMillis()}"))) {
                Log.w("PearTube", "A damaged state file is set aside under a new name.")
            }
        }
    }
}
