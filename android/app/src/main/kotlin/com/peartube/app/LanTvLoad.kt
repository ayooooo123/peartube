package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

/** One title as a TV on this network gets it: an address that the TV can open, or a link for the TV's own node. */
data class LanTvTitle(
    val title: String,
    val streamUrl: String = "",
    val watchLink: String = "",
    val artist: String = "",
    val album: String = "",
    val artUrl: String = "",
    val entryKey: String = "",
    val entryId: String = "",
    val mediaKind: String = "video",
    val startPositionMs: Long = 0L,
) {
    fun json(): JSONObject = JSONObject()
        .put("streamUrl", streamUrl)
        .put("watchLink", watchLink)
        .put("title", title)
        .put("artist", artist)
        .put("album", album)
        .put("artUrl", artUrl)
        .put("entryKey", entryKey)
        .put("entryId", entryId)
        .put("mediaKind", mediaKind)
        .put("startPositionMs", startPositionMs.coerceAtLeast(0L))
}

/** A cast that this phone started on a TV on its network, so Stop and "Play on phone" can go back to it. */
data class LanTvOrigin(val deviceId: String, val loadId: String, val pending: PendingCast) {
    /** Whether [session] still plays this cast, and not something started since. */
    fun playsIn(session: LanTvCastSession?): Boolean =
        session != null && session.device.id == deviceId && session.loadId == loadId && session.loadState == "loaded"
}

sealed interface LanTvStart {
    data object Waiting : LanTvStart
    data object Playing : LanTvStart
    data class Failed(val reason: String) : LanTvStart
}

/** Rules for a load to a TV that is on this network and not paired. */
object LanTvLoad {
    // What a TV that plays library titles names in its state: Android TV opens the link on its own node, Apple TV
    // looks for the key and the link on the relay that it is connected to.
    private val LIBRARY_CAPABILITIES = setOf("watchLink", "entryKey")
    /** How long a TV may take to find a title on its own node and show it. */
    const val START_TIMEOUT_MS = 45_000L
    private const val WATCH_PREFIX = "peartube://watch/"
    private const val MAX_QUEUE = 100
    // The TV reads one request of up to 64 KiB, headers included. The rest is for the request line and headers.
    private const val MAX_BODY_BYTES = 65_536 - 1_024

    /** An address that only this app can open, never one for a TV. */
    fun isPhoneInternal(url: String): Boolean =
        runCatching { URI(url.trim()).host }.getOrNull().equals("peartube.ipc", ignoreCase = true)

    /** The link of a library title, or "" when [entry] has none. */
    fun watchLink(entry: Entry?): String =
        entry?.magnetUrl?.trim()?.takeIf { it.startsWith(WATCH_PREFIX) }.orEmpty()

    // A private title stays out of the plain HTTP that a load travels over; pairing sends it encrypted.
    fun isPrivate(entry: Entry?): Boolean = entry != null && (entry.isPrivate || entry.locked)

    /** Why [tv] cannot play [title], in words for the user, or null when the load can go out. */
    fun problem(tv: LanTvCastSession, title: LanTvTitle, private: Boolean): String? {
        val name = tv.device.name
        val pairs = tv.device.isAndroidTv
        return when {
            private && pairs -> "This title is private. Pair $name to play it there."
            private -> "This title is private, so it can’t play on $name."
            title.streamUrl.isNotEmpty() -> null
            title.watchLink.isEmpty() -> "$name can’t open this stream. It plays only on this phone."
            tv.capabilities.any { it in LIBRARY_CAPABILITIES } -> null
            else -> "The PearTube app on $name is too old to open library titles from this list. " +
                if (pairs) "Pair the TV to play this now, or update its app." else "Update it to play this."
        }
    }

    /**
     * What to tell after a load of a library title that did not play. The TV gives no reason, so that nobody on the
     * network can find out what it holds; pairing is the way to a title that only the TV's own account may play.
     */
    fun pairHint(tv: LanTvCastDevice, title: LanTvTitle): String =
        if (tv.isAndroidTv && title.watchLink.isNotEmpty()) " Pair the TV to play titles that this list can’t." else ""

    /** Adds to [body] the [tracks] around the one at [index] that fit with it in one request. */
    fun putQueue(body: JSONObject, tracks: List<LanTvTitle>, index: Int) {
        fun bytes(json: Any) = json.toString().toByteArray(Charsets.UTF_8).size
        var first = index
        var last = index
        // With the queue's own names and numbers; each track also takes a comma.
        var size = bytes(body) + 64 + bytes(tracks[index].json())
        fun take(i: Int): Boolean {
            val more = tracks.getOrNull(i)?.let { bytes(it.json()) + 1 } ?: return false
            if (last - first + 2 > MAX_QUEUE || size + more > MAX_BODY_BYTES) return false
            size += more
            return true
        }
        // The next tracks matter most; what room is left goes to the ones before.
        while (take(last + 1)) last++
        while (take(first - 1)) first--
        val items = JSONArray()
        for (i in first..last) items.put(tracks[i].json())
        body.put("queue", items).put("queueIndex", index - first)
    }
}

/**
 * Decides from the TV's state reads whether the load [loadId] really plays. "Playing" alone is not enough: a TV says
 * it as soon as its player opens, so the position must also move.
 */
class LanTvStartWatch(private val loadId: String) {
    private var firstPositionMs: Long? = null

    fun read(st: LanTvCastSession): LanTvStart {
        // A TV with an older app names no load; its state is then about whatever it plays.
        if (st.loadId.isNotEmpty()) {
            if (st.loadId != loadId) return LanTvStart.Failed("Something else started on the TV")
            when (st.loadState) {
                "failed" -> return LanTvStart.Failed(st.loadError)
                "ended" -> return LanTvStart.Failed("It stopped before it played")
                "opening" -> return LanTvStart.Waiting
            }
        }
        if (st.status == "error" || !st.error.isNullOrBlank()) return LanTvStart.Failed(st.error.orEmpty())
        if (!st.playing || st.buffering) return LanTvStart.Waiting
        val first = firstPositionMs
        if (first == null) firstPositionMs = st.positionMs
        return if (first == null || first == st.positionMs) LanTvStart.Waiting else LanTvStart.Playing
    }
}
