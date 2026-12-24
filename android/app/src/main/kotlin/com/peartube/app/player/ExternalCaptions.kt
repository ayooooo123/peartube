package com.peartube.app.player

import com.peartube.shared.openNetworkConnection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.net.HttpURLConnection
import java.net.URL
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

/** One timed caption: [text] shows from [startMs] until just before [endMs]. */
data class CaptionCue(val startMs: Long, val endMs: Long, val text: String)

/**
 * The cues of one caption track in start order. The player looks up the text for each position it
 * shows, so a seek in either direction needs no state of its own.
 */
class CaptionCues private constructor(private val cues: List<CaptionCue>) {
    private val longestMs = cues.maxOfOrNull { it.endMs - it.startMs } ?: 0L

    val isEmpty: Boolean get() = cues.isEmpty()

    /** The text on screen at [positionMs], or null between cues. Overlapping cues stack in start order. */
    fun textAt(positionMs: Long): String? {
        var lo = 0
        var hi = cues.size
        while (lo < hi) {
            val mid = (lo + hi) ushr 1
            if (cues[mid].startMs <= positionMs) lo = mid + 1 else hi = mid
        }
        // A cue that starts more than the longest cue's length before the position has ended.
        var first = lo
        while (first > 0 && positionMs - cues[first - 1].startMs < longestMs) first--
        val lines = (first until lo).map { cues[it] }.filter { positionMs < it.endMs }.map { it.text }
        return lines.takeIf { it.isNotEmpty() }?.joinToString("\n")
    }

    companion object {
        private val TIMING = Regex("""^\s*((?:\d+:)?\d{1,2}:\d{2}\.\d{3})\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}\.\d{3})""")
        private val TAG = Regex("<[^>]*>")

        /**
         * WebVTT as YouTube serves it (`fmt=vtt`). Keeps each cue's timing and plain text; drops the
         * header, NOTE/STYLE/REGION blocks, cue settings, voice and word-timing tags.
         */
        @JvmStatic
        fun parseVtt(text: String): CaptionCues {
            val cues = ArrayList<CaptionCue>()
            for (block in text.replace("\r\n", "\n").replace('\r', '\n').split(Regex("\n{2,}"))) {
                val lines = block.split('\n')
                val at = lines.indexOfFirst { "-->" in it }
                if (at < 0) continue
                val timing = TIMING.find(lines[at]) ?: continue
                val start = timestampMs(timing.groupValues[1])
                val end = timestampMs(timing.groupValues[2])
                val body = lines.drop(at + 1)
                    .map { unescape(it.replace(TAG, "")).trim() }
                    .filter { it.isNotEmpty() }
                    .joinToString("\n")
                if (end > start && body.isNotEmpty()) cues += CaptionCue(start, end, body)
            }
            cues.sortBy { it.startMs }
            return CaptionCues(cues)
        }

        private fun timestampMs(raw: String): Long {
            val parts = raw.split(':')
            val (seconds, millis) = parts.last().split('.').map { it.toLong() }
            val minutes = parts[parts.size - 2].toLong()
            val hours = if (parts.size == 3) parts[0].toLong() else 0L
            return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis
        }

        private fun unescape(s: String): String =
            s.replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ")
                .replace("&lrm;", "").replace("&rlm;", "").replace("&amp;", "&")
    }
}

private const val RETRY_FLOOR_MS = 5_000L
private const val RETRY_CEILING_MS = 10 * 60_000L
private const val BACKOFF_FIRST_MS = 15_000L

/**
 * How long to wait before asking for a rate-limited caption track again. [retryAfter] is the
 * relay's Retry-After header (seconds or an HTTP date); without one, the wait doubles from 15 s
 * per [attempt] (0 first). Always between 5 s and 10 min, so a bad header never hammers YouTube
 * and never gives up for good.
 */
fun captionRetryDelayMs(retryAfter: String?, attempt: Int, nowMs: Long): Long {
    val raw = retryAfter?.trim().orEmpty()
    val asked = raw.toLongOrNull()?.takeIf { it >= 0 }?.let { it * 1000 }
        ?: runCatching { ZonedDateTime.parse(raw, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli() - nowMs }
            .getOrNull()
    val wait = asked ?: (BACKOFF_FIRST_MS shl attempt.coerceIn(0, 6))
    return wait.coerceIn(RETRY_FLOOR_MS, RETRY_CEILING_MS)
}

/** What the relay answered for one caption track. */
sealed interface CaptionFetch {
    data class Loaded(val cues: CaptionCues) : CaptionFetch

    /** HTTP 429: try again after [captionRetryDelayMs]. */
    data class RateLimited(val retryAfter: String?) : CaptionFetch

    /** HTTP 204: a privacy mode (P2P-only or private routing) keeps captions off. */
    data object Refused : CaptionFetch

    /** Any other answer: the track is gone, empty or unreadable. */
    data object Missing : CaptionFetch
}

/** Loads one caption track from the local relay ([url] from the watch reply). Never throws. */
suspend fun fetchCaptions(url: String): CaptionFetch = withContext(Dispatchers.IO) {
    var conn: HttpURLConnection? = null
    try {
        conn = openNetworkConnection(URL(url)).apply {
            connectTimeout = 8_000
            readTimeout = 20_000
        }
        when (conn.responseCode) {
            200 -> CaptionCues.parseVtt(conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() })
                .let { if (it.isEmpty) CaptionFetch.Missing else CaptionFetch.Loaded(it) }
            204 -> CaptionFetch.Refused
            429 -> CaptionFetch.RateLimited(conn.getHeaderField("Retry-After"))
            else -> CaptionFetch.Missing
        }
    } catch (e: java.io.IOException) {
        CaptionFetch.Missing
    } finally {
        conn?.disconnect()
    }
}
