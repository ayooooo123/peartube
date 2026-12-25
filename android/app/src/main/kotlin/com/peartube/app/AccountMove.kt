package com.peartube.app

import android.util.AtomicFile
import com.peartube.shared.PlainRead
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

const val NETWORK_PREFS_KEY = "prefs:network"

fun sourceAccountKey(channel: String) = "source:${channel.lowercase(Locale.ROOT)}"

fun shelfAccountKey(peer: String) = "shelf:$peer"

/**
 * Writes [items] (account key to value) to the account, except those it already holds. Returns the keys that a read
 * after the writes found there: only their local copies may go. [records] reads the account's records by key.
 */
suspend fun moveToAccount(
    items: Map<String, JSONObject>,
    records: suspend () -> JSONObject,
    put: suspend (key: String, value: JSONObject) -> Unit,
): Set<String> {
    if (items.isEmpty()) return emptySet()
    val before = runCatching { records() }.getOrNull()
    val held = items.filter { (key, value) -> before?.optJSONObject(key)?.optJSONObject("value")?.covers(value) == true }.keys
    for ((key, value) in items) if (key !in held) runCatching { put(key, value) }
    val after = runCatching { records() }.getOrNull() ?: return emptySet()
    return items.keys.filterTo(HashSet()) { key ->
        val now = after.optJSONObject(key) ?: return@filterTo false
        // The account cleans values, so a new revision shows that a write landed, not an equal value. Without the
        // first read a revision shows nothing, and the value must match.
        val old = before?.optJSONObject(key)
        when {
            key in held -> true
            now.optJSONObject("value")?.covers(items.getValue(key)) == true -> true
            before == null -> false
            else -> old == null || old.optLong("rev") != now.optLong("rev")
        }
    }
}

/** True when this account value is as new as [local], or equal where [local] has no time of its own. */
private fun JSONObject.covers(local: JSONObject): Boolean {
    val time = listOf("updatedAt", "visitedAt").firstOrNull { local.optLong(it) > 0L }
    if (time != null) return optLong(time) >= local.optLong(time)
    return local.keys().asSequence().all { it == "addedAt" || optString(it) == local.optString(it) }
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
