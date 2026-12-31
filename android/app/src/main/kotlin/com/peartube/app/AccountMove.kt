package com.peartube.app

import android.util.AtomicFile
import androidx.core.util.readText
import androidx.core.util.writeText
import com.peartube.shared.PlainRead
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.util.Locale

const val NETWORK_PREFS_KEY = "prefs:network"

fun sourceAccountKey(channel: String) = "source:${channel.lowercase(Locale.ROOT)}"

fun shelfAccountKey(peer: String) = "shelf:$peer"

/**
 * Writes [items] (account key to value) to the account, except those it already holds and those that would replace a
 * value of another device that may be newer. Returns the keys that a read after the writes found there: only their
 * local copies may go. [records] reads the account's records by key. [accountKey] names the open account: when it
 * changes during the move, the move stops before the next write and nothing counts as moved.
 */
suspend fun moveToAccount(
    items: Map<String, JSONObject>,
    accountKey: suspend () -> String,
    records: suspend () -> JSONObject,
    put: suspend (key: String, value: JSONObject) -> JSONObject,
): Set<String> {
    if (items.isEmpty()) return emptySet()
    val account = runCatching { accountKey() }.getOrNull()
    if (account.isNullOrBlank()) return emptySet()
    val before = runCatching { records() }.getOrNull() ?: return emptySet()
    val held = HashSet<String>()
    val accepted = HashSet<String>()
    for ((key, value) in items) {
        val old = before.optJSONObject(key)?.optJSONObject("value")
        when {
            old?.covers(value) == true -> held += key
            old?.mayBeNewerThan(value) == true -> {}
            runCatching { accountKey() }.getOrNull() != account -> return emptySet()
            else -> runCatching { put(key, value) }.onSuccess { if (!it.optBoolean("queued")) accepted += key }
        }
    }
    val after = runCatching { records() }.getOrNull() ?: return emptySet()
    if (runCatching { accountKey() }.getOrNull() != account) return emptySet()
    return items.keys.filterTo(HashSet()) { key ->
        val now = after.optJSONObject(key) ?: return@filterTo false
        val old = before.optJSONObject(key)
        key in held ||
            now.optJSONObject("value")?.covers(items.getValue(key)) == true ||
            // The account cleans values, so an accepted write may read back different: a new revision shows it landed.
            // After a refused or queued write, a new revision is the work of another device.
            (key in accepted && (old == null || old.optLong("rev") != now.optLong("rev")))
    }
}

/** The field with the time of this value, or null when it has no time of its own. */
private fun JSONObject.timeField() = listOf("updatedAt", "visitedAt").firstOrNull { optLong(it) > 0L }

/** True when this account value is as new as [local], or equal where [local] has no time of its own. */
private fun JSONObject.covers(local: JSONObject): Boolean {
    val time = local.timeField() ?: return local.keys().asSequence().all { it == "addedAt" || optString(it) == local.optString(it) }
    return optLong(time) >= local.optLong(time)
}

/**
 * True when [local] has no time to compare and would replace something set in this account value. The sync from the
 * account then brings this value to the phone, and the next move finds both equal.
 */
private fun JSONObject.mayBeNewerThan(local: JSONObject): Boolean = local.timeField() == null &&
    local.keys().asSequence().any { it != "addedAt" && optString(it) !in listOf("", "[]", "false", local.optString(it)) }

/** The network settings of this phone, one text for each. */
fun Settings.networkItems() = relayThrough + bootstrap + listOfNotNull("privateRouting".takeIf { privateRouting })

/**
 * The person's answer when this phone was linked: may what it held before go to that account? After a "no" the file
 * keeps the follows of before, and hashes of the queue and the network settings. A damaged file counts as "no".
 */
class LinkAnswer(dir: File) {
    private val file = AtomicFile(File(dir, "link-answer.json"))
    @Volatile private var saved: JSONObject? = try {
        JSONObject(file.readText())
    } catch (_: FileNotFoundException) {
        null
    } catch (_: Exception) {
        JSONObject()
    }

    /**
     * False without an answer: a phone that was never linked, or was linked before the app saved one. A "yes" ends an
     * earlier "no" only when its link has finished.
     */
    val declined get() = declines(saved)

    private fun declines(note: JSONObject?): Boolean = note != null &&
        (note.optString("answer") != "yes" || declines(note.optJSONObject("link")?.optJSONObject("before")))

    /** True when one of [items] was on this phone before a link that the person declined to import into. */
    fun holdsBack(items: List<String>): Boolean {
        val held = (saved ?: return false).optJSONArray("held") ?: return true
        val hashes = items.mapTo(HashSet()) { it.hashCode() }
        return (0 until held.length()).any { held.optInt(it) in hashes }
    }

    /**
     * A link that has begun and has not finished: the account (blank when it could not be read), the channel, the
     * follows and the answer of before it. A finished one keeps only the declined follows, of the earlier links too.
     */
    val openLink get() = saved?.optJSONObject("link")?.takeIf { it.has("tracker") }

    /** [before] and [account] are the settings file and the open account of before the link. */
    fun save(yes: Boolean, before: Settings, items: List<String>, account: String) {
        // A copy, because the answer of before must come back unchanged. A damaged one has no list and holds back all.
        val held = if (saved == null) JSONArray() else saved?.optJSONArray("held")?.let { JSONArray(it.toString()) }
        if (!yes) items.forEach { held?.put(it.hashCode()) }
        val follows = JSONArray(before.sources.map { it.toJson() })
        val link = JSONObject().put("account", account).put("tracker", before.tracker).put("follows", follows).put("before", saved)
        write(JSONObject().put("answer", if (yes) "yes" else "no").put("held", held).put("link", link))
    }

    fun finishLink() {
        val done = JSONObject(saved.toString())
        if (done.optString("answer") == "yes") done.put("held", JSONArray())
        write(done.put("link", JSONObject().put("follows", JSONArray(declinedFollows(done)))))
    }

    private fun declinedFollows(note: JSONObject?): List<Any> {
        val link = note?.optJSONObject("link") ?: return emptyList()
        val follows = link.getJSONArray("follows")
        val own = if (note?.optString("answer") == "yes" && link.has("tracker")) 0 else follows.length()
        return declinedFollows(link.optJSONObject("before")) + List(own) { follows[it] }
    }

    fun undoLink() = write(openLink?.optJSONObject("before"))

    /** Reads the file back: [AtomicFile] only logs a rename that failed. */
    private fun write(next: JSONObject?) {
        val text = next?.toString()
        if (text == null) file.delete() else file.writeText(text)
        check(runCatching { file.readText() }.getOrNull() == text) { "Could not save your answer on this phone." }
        saved = next
    }
}

/**
 * The settings file while a vault is set up. The account holds the sources and the network settings, but each stays in
 * the file until it was [moved]: [disk] is the file as it is now.
 */
fun Settings.forVaultDisk(disk: Settings, moved: Set<String>): Settings {
    val wanted = sources.mapTo(HashSet()) { sourceAccountKey(it.key) }
    val networkMoved = NETWORK_PREFS_KEY in moved
    return forDisk(vaultConfigured = true).copy(
        sources = disk.sources.filter { spec -> sourceAccountKey(spec.key).let { it in wanted && it !in moved } },
        relayThrough = if (networkMoved || disk.relayThrough.isEmpty()) emptyList() else relayThrough,
        bootstrap = if (networkMoved || disk.bootstrap.isEmpty()) emptyList() else bootstrap,
    )
}

fun readPlainHistory(file: AtomicFile): PlainRead<Map<String, WatchProgress>> = PlainRead.of(file, emptyMap()) { text, bad ->
    val json = JSONObject(text)
    buildMap {
        for (key in json.keys()) {
            runCatching { WatchProgress.from(json.getJSONObject(key)) }.onSuccess { put(key, it) }.onFailure { bad() }
        }
    }
}

fun readPlainRecentWatches(file: AtomicFile): PlainRead<List<RecentWatchEntry>> = PlainRead.of(file, emptyList()) { text, bad ->
    val items = JSONObject(text).getJSONArray("items")
    for (i in 0 until items.length()) if (items.optJSONObject(i)?.let(RecentWatchEntry::fromJson) == null) bad()
    RecentWatchStoreLogic.fromJsonString(text)
}

fun readPlainShelves(file: AtomicFile): PlainRead<List<VisitedShelf>> = PlainRead.of(file, emptyList()) { text, bad ->
    val items = JSONArray(text)
    (0 until items.length()).mapNotNull { i ->
        items.optJSONObject(i)?.let(VisitedShelf::from)?.takeIf { it.peer.isNotBlank() }.also { if (it == null) bad() }
    }
}
