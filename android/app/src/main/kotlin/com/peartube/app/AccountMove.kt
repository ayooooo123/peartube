package com.peartube.app

import android.util.AtomicFile
import com.peartube.shared.PlainRead
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale
import kotlinx.coroutines.flow.MutableStateFlow

const val NETWORK_PREFS_KEY = "prefs:network"
const val SOULSEEK_KEY = "soulseek:config"

fun sourceAccountKey(channel: String) = "source:${channel.lowercase(Locale.ROOT)}"

fun shelfAccountKey(peer: String) = "shelf:$peer"

/** The time of an entry that has none of its own. It only fills a gap: any real time in the account wins. Never show it. */
const val UNKNOWN_TIME = 1L

/**
 * The person's answer when this phone was linked to an account: may what it held before go there? It is saved before the
 * first account call, so that a later pass or start knows it too. A file that was cut short counts as "no".
 */
class LinkAnswer(private val file: File) {
    @Volatile private var lines: List<String>? = if (file.exists()) runCatching { file.readLines() }.getOrDefault(emptyList()) else null

    /** False when this phone was never linked. */
    val linked: Boolean get() = lines != null
    val sendsLocalItems: Boolean get() = lines.let { it == null || it.firstOrNull() == YES }

    /** True while the answer is "Not now", so Settings offers to add the items later. */
    val waiting = MutableStateFlow(!sendsLocalItems)

    fun save(send: Boolean, queue: List<TrackItem>) = write(listOf(if (send) YES else "no") + queue.map(::mark))

    /** The person changed "Not now" to "Yes". */
    fun allow() = write(listOf(YES) + lines.orEmpty().drop(1))

    private fun write(next: List<String>) {
        file.writeText(next.joinToString("\n"))
        lines = next
        waiting.value = !sendsLocalItems
    }

    /** True while [queue] still has a song that was queued before the link. */
    fun holds(queue: List<TrackItem>): Boolean = lines?.drop(1)?.toHashSet()?.let { old -> queue.any { mark(it) in old } } == true

    /** Not the key itself: the file is not sealed. */
    private fun mark(track: TrackItem) = track.key.hashCode().toString()

    private companion object {
        const val YES = "yes"
    }
}

/**
 * Writes [items] (account key to value) to the account, except those it already holds and those that would replace a
 * value of another device that may be newer. Returns the keys that a read after the writes found there: only their
 * local copies may go. [records] reads the account's records by key. [accountKey] names the open account: when it
 * changes during the move, the reads belong to two accounts and nothing counts as moved. The keys in [hold] are never
 * written; they count as moved only when the account holds them already.
 */
suspend fun moveToAccount(
    items: Map<String, JSONObject>,
    hold: Set<String>,
    accountKey: suspend () -> String,
    records: suspend () -> JSONObject,
    put: suspend (key: String, value: JSONObject) -> JSONObject,
): Set<String> {
    if (items.isEmpty()) return emptySet()
    val account = runCatching { accountKey() }.getOrNull()
    val before = runCatching { records() }.getOrNull() ?: return emptySet()
    val held = HashSet<String>()
    val accepted = HashSet<String>()
    for ((key, value) in items) {
        val old = before.optJSONObject(key)?.optJSONObject("value")
        when {
            old?.covers(value) == true -> held += key
            key in hold || old?.mayBeNewerThan(value) == true -> {}
            else -> runCatching { put(key, value) }.onSuccess {
                when {
                    // The account has something newer, such as a delete.
                    it.optBoolean("skipped") -> held += key
                    !it.optBoolean("queued") -> accepted += key
                }
            }
        }
    }
    val after = runCatching { records() }.getOrNull() ?: return emptySet()
    if (account.isNullOrBlank() || runCatching { accountKey() }.getOrNull() != account) return emptySet()
    return items.keys.filterTo(HashSet()) { key ->
        if (key in held) return@filterTo true
        val now = after.optJSONObject(key) ?: return@filterTo false
        val old = before.optJSONObject(key)
        now.optJSONObject("value")?.covers(items.getValue(key)) == true ||
            // The account cleans values, so an accepted write may read back different: a new revision shows it landed.
            // After a refused or queued write, a new revision is the work of another device.
            (key in accepted && (old == null || old.optLong("rev") != now.optLong("rev")))
    }
}

/** The field with the time of this value, or null when it has no time of its own. */
private fun JSONObject.timeField() = listOf("updatedAt", "visitedAt").firstOrNull { optLong(it) > UNKNOWN_TIME }

private val TIME_FIELDS = setOf("addedAt", "updatedAt", "visitedAt")

/** True when this account value is as new as [local], or equal where [local] has no time of its own. */
private fun JSONObject.covers(local: JSONObject): Boolean {
    val time = local.timeField() ?: return local.keys().asSequence().all { it in TIME_FIELDS || optString(it) == local.optString(it) }
    return optLong(time) >= local.optLong(time)
}

/**
 * True when [local] has no time to compare and is a channel or a creator, whose name here may be old, or would replace
 * something set in this account value. The sync from the account then brings this value to the phone, and the next move
 * finds both equal.
 */
private fun JSONObject.mayBeNewerThan(local: JSONObject): Boolean = local.timeField() == null &&
    (local.has("addedAt") ||
        local.keys().asSequence().any { it !in TIME_FIELDS && optString(it) !in listOf("", "[]", "false", local.optString(it)) })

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
