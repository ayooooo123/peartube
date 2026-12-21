package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The library's account writes (like:<song id>, artist:<id>): one at a time, in the order they were made, each kept
 * in [file] until the account confirms it. A delete (a null value) stays pending until then, so a merge that still
 * finds the item on the account cannot bring it back (LibrarySyncReducer.withoutPending). A later write for the same
 * key replaces the waiting one and goes out after the one in flight.
 *
 * [send] makes one account write and returns whether the account took it; it blocks, so [flush] runs off the main
 * thread.
 */
class LibraryAccountWrites(
    private val file: File,
    private val send: (key: String, value: JSONObject?) -> Boolean,
) {
    private class Write(val key: String, val value: JSONObject?) {
        var failed = false
    }

    private val lock = Any()
    private val sending = Any()
    private val pending = LinkedHashMap<String, Write>()
    private var needsSave = false

    init {
        runCatching { JSONArray(file.readText()) }.getOrNull()?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val key = o.optString("key").trim()
                if (key.isNotEmpty()) pending[key] = Write(key, o.optJSONObject("value"))
            }
        }
    }

    /** The keys whose write the account has not confirmed yet. */
    fun pendingKeys(): Set<String> = synchronized(lock) { pending.keys.toSet() }

    /** Records a put of [value], or a delete when it is null, for [key]; [flush] sends it. */
    fun enqueue(key: String, value: JSONObject?) {
        synchronized(lock) {
            pending[key] = Write(key, value)
            persist()
        }
    }

    /** Publish the whole import alongside local edits. The IO writer saves it before dispatch. */
    fun enqueueAll(items: Map<String, JSONObject>) = synchronized(lock) {
        for ((key, value) in items) pending[key] = Write(key, value)
        if (items.isNotEmpty()) needsSave = true
    }

    fun persistBatch() = synchronized(lock) {
        if (needsSave) persist()
    }

    /** Sends the waiting writes in order and stops at the first the account does not take. Returns whether none wait. */
    fun flush(): Boolean = synchronized(sending) {
        var next = first()
        while (next != null) {
            val write = next
            if (!runCatching { send(write.key, write.value) }.getOrDefault(false)) {
                synchronized(lock) {
                    // Retry a transient failure first. A repeated rejection yields to other keys.
                    if (write.failed && pending.size > 1 && pending[write.key] === write) {
                        pending.remove(write.key)
                        pending[write.key] = write
                        persist()
                    }
                    write.failed = true
                }
                return@synchronized false
            }
            synchronized(lock) {
                if (pending[write.key] === write) pending.remove(write.key)
                persist()
            }
            next = first()
        }
        synchronized(lock) { pending.isEmpty() }
    }

    private fun first(): Write? = synchronized(lock) {
        if (needsSave) persist()
        if (needsSave) null else pending.values.firstOrNull()
    }

    private fun persist() {
        val arr = JSONArray()
        for (w in pending.values) arr.put(JSONObject().put("key", w.key).apply { w.value?.let { put("value", it) } })
        val tmp = File(file.path + ".tmp")
        val data = arr.toString()
        needsSave = runCatching {
            tmp.writeText(data)
            if (!tmp.renameTo(file)) {
                file.writeText(data)
                tmp.delete()
            }
        }.isFailure
    }
}
