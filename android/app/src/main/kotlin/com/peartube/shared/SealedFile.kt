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
 * [load] or [save] that opens the file merges them in.
 */
class SealedFile<T : Any>(
    file: File,
    private val seal: (T) -> ByteArray,
    private val open: (ByteArray) -> T?,
    private val merge: (older: T, newer: T) -> T,
) {
    private class Read<T>(val value: T?, val blocked: Boolean)

    private val main = AtomicFile(file)
    private val later = AtomicFile(File(file.parentFile, "${file.name}.later"))
    private var waiting: T? = null
    private var warned = false

    @Synchronized fun load(): SealedSnapshot<T?> {
        val old = read(main)
        val new = read(later)
        val whole = !old.blocked && !new.blocked
        val value = listOfNotNull(old.value, new.value, waiting).reduceOrNull(merge)
        if (whole && value != null && (new.value != null || waiting != null)) save(value, whole = true)
        return SealedSnapshot(value, whole)
    }

    /**
     * True once [value] is sealed on disk. With [whole] it replaces the file: the caller loaded all of it. Otherwise it
     * is merged with what the file holds.
     */
    @Synchronized fun save(value: T, whole: Boolean): Boolean {
        val old = if (whole) Read<T>(null, false) else read(main)
        val new = if (whole) Read<T>(null, false) else read(later)
        val next = if (whole) value else listOfNotNull(old.value, new.value, waiting, value).reduce(merge)
        val saved = if (old.blocked) !new.blocked && write(later, next) else write(main, next)
        waiting = if (saved) null else next
        if (saved && !old.blocked && !new.blocked) later.delete()
        return saved
    }

    @Synchronized fun delete() {
        main.delete()
        later.delete()
        waiting = null
    }

    private fun read(file: AtomicFile): Read<T> {
        val value = runCatching { open(file.readFully()) }.getOrNull()
        val blocked = value == null && file.baseFile.isFile
        if (blocked && !warned) {
            warned = true
            Log.w("PearTube", "A sealed state file does not open. It is kept, and new entries are stored beside it.")
        }
        return Read(value, blocked)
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
        fun watchHistory(dir: File) = personal(
            File(dir, SealedPersonalBlob.WATCH_HISTORY_FILE),
            SealedPersonalBlob::encodeWatchHistory,
            SealedPersonalBlob::decodeWatchHistory,
        ) { older: Map<String, WatchProgress>, newer -> SealedPersonalBlob.mergeWatchHistory(older, newer) }

        fun recentWatches(dir: File) = personal(
            File(dir, SealedPersonalBlob.RECENT_WATCHES_FILE),
            RecentWatchStoreLogic::toJsonString,
            RecentWatchStoreLogic::fromJsonString,
        ) { older, newer -> SealedPersonalBlob.mergeRecentWatches(older, newer) }

        fun furthest(dir: File) = SealedFile<Map<String, Long>>(
            File(dir, SealedFurthest.FILE_NAME),
            { SealedFurthest.seal(it, SealedFurthest.keystoreKey()) },
            { SealedFurthest.open(it, SealedFurthest.keystoreKey()) },
            SealedFurthest::merge,
        )

        /** A file of JSON text sealed under the key of [SealedPersonalBlob]. */
        fun <T : Any> personal(file: File, encode: (T) -> String, decode: (String) -> T, merge: (T, T) -> T) = SealedFile(
            file,
            { SealedPersonalBlob.sealString(encode(it), SealedPersonalBlob.keystoreKey()) },
            { bytes -> SealedPersonalBlob.openString(bytes, SealedPersonalBlob.keystoreKey())?.let(decode) },
            merge,
        )
    }
}

/** A plain state file as it was read: [Damaged] when some or all of it did not parse, [Unreadable] when no bytes came. */
class PlainRead<out T>(val value: T, private val state: State) {
    enum class State { Whole, Damaged, Unreadable }

    val unreadable: Boolean get() = state == State.Unreadable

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
