package com.peartube.app

import java.net.URI
import java.util.Locale

private val YT_VIDEO_ID_RE = Regex("^[A-Za-z0-9_-]{11}$")
private val RUMBLE_VIDEO_PATH_RE = Regex("^/v[a-z0-9]{4,}(?:-[^/]*)?(?:\\.html)?/?$", RegexOption.IGNORE_CASE)
private val RUMBLE_EMBED_PATH_RE = Regex("^/embed/v[a-z0-9]{4,}/?$", RegexOption.IGNORE_CASE)
private val RUMBLE_CHANNEL_PATH_RE = Regex("^/(?:c|user)/[^/]+/?$", RegexOption.IGNORE_CASE)
private val YT_CHANNEL_PATH_RE = Regex("^/(?:@[^/]+|channel/UC[A-Za-z0-9_-]+|c/[^/]+|user/[^/]+)(?:/(?:videos|streams|shorts|live|featured))?/?$", RegexOption.IGNORE_CASE)
private val HMS_TIME_RE = Regex("^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s?)?$", RegexOption.IGNORE_CASE)

sealed interface DirectPlayableLink {
    data class YouTubeMusic(
        val videoId: String,
        val canonicalUrl: String,
    ) : DirectPlayableLink

    data class DiscoverVideo(
        val url: String,
        val source: String,
        val startPositionMs: Long = 0L,
    ) : DirectPlayableLink

    data class DiscoverChannel(
        val url: String,
        val source: String,
    ) : DirectPlayableLink
}

fun isLoopbackHttpUrl(rawUrl: String): Boolean {
    val uri = runCatching { URI(rawUrl.trim()) }.getOrNull() ?: return false
    val host = uri.host?.lowercase(Locale.ROOT).orEmpty()
    return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
}

/** Returns the public webpage, magnet, or non-loopback stream link for an active video. */
fun copyableVideoSourceLink(
    entry: Entry,
    activeExternal: ActiveExternalPlayback?,
): String? {
    activeExternal?.discoverUrl?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    entry.magnetUrl.trim().takeIf { it.isNotEmpty() }?.let { return it }
    val raw = entry.streamUrl.trim()
    if ((raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)) &&
        !isLoopbackHttpUrl(raw)
    ) {
        return raw
    }
    return null
}

fun parseUrlStartPositionMs(rawQuery: String?): Long {
    if (rawQuery.isNullOrBlank()) return 0L
    val params = rawQuery.split('&').mapNotNull { pair ->
        val idx = pair.indexOf('=')
        if (idx <= 0) null
        else pair.substring(0, idx).lowercase(Locale.ROOT) to pair.substring(idx + 1)
    }.toMap()
    val rawTime = (params["t"] ?: params["start"] ?: params["time_continue"])?.trim().orEmpty()
    if (rawTime.isEmpty()) return 0L
    rawTime.toLongOrNull()?.takeIf { it > 0L }?.let { return it * 1_000L }
    val m = HMS_TIME_RE.matchEntire(rawTime) ?: return 0L
    val hours = m.groupValues[1].toLongOrNull() ?: 0L
    val minutes = m.groupValues[2].toLongOrNull() ?: 0L
    val seconds = m.groupValues[3].toLongOrNull() ?: 0L
    val totalSec = hours * 3_600L + minutes * 60L + seconds
    return if (totalSec > 0L) totalSec * 1_000L else 0L
}

private fun queryParam(rawQuery: String?, name: String): String? {
    if (rawQuery.isNullOrBlank()) return null
    for (pair in rawQuery.split('&')) {
        val idx = pair.indexOf('=')
        if (idx <= 0) continue
        if (pair.substring(0, idx).equals(name, ignoreCase = true)) {
            return pair.substring(idx + 1).trim().takeIf { it.isNotEmpty() }
        }
    }
    return null
}

private fun extractYouTubeVideoIdFromUri(host: String, path: String, query: String?): String? {
    if (host == "youtu.be") {
        val seg = path.trim('/').substringBefore('/')
        return seg.takeIf { YT_VIDEO_ID_RE.matches(it) }
    }
    val vParam = queryParam(query, "v")
    if (vParam != null && YT_VIDEO_ID_RE.matches(vParam)) return vParam
    val segments = path.trim('/').split('/').filter { it.isNotEmpty() }
    if (segments.size >= 2 && segments[0].lowercase(Locale.ROOT) in setOf("shorts", "live", "embed")) {
        return segments[1].takeIf { YT_VIDEO_ID_RE.matches(it) }
    }
    return null
}

/**
 * Classifies shared or tapped links from YouTube, YouTube Music, Rumble, and Odysee so PearTube
 * can play them immediately (like Grayjay, NewPipe, and RiMusic) instead of opening the Add sheet.
 */
fun classifyDirectPlayableLink(rawUrl: String): DirectPlayableLink? {
    val clean = rawUrl.trim()
    if (!clean.startsWith("http://", ignoreCase = true) && !clean.startsWith("https://", ignoreCase = true)) {
        return null
    }
    val uri = runCatching { URI(clean) }.getOrNull() ?: return null
    val host = uri.host?.lowercase(Locale.ROOT)?.removePrefix("www.").orEmpty()
    val path = uri.rawPath.orEmpty()
    val startMs = parseUrlStartPositionMs(uri.rawQuery)

    if (host == "music.youtube.com") {
        val videoId = extractYouTubeVideoIdFromUri(host, path, uri.rawQuery) ?: return null
        return DirectPlayableLink.YouTubeMusic(
            videoId = videoId,
            canonicalUrl = "https://music.youtube.com/watch?v=$videoId",
        )
    }

    if (host == "youtube.com" || host == "m.youtube.com" || host == "youtu.be") {
        val videoId = extractYouTubeVideoIdFromUri(host, path, uri.rawQuery)
        if (videoId != null) {
            return DirectPlayableLink.DiscoverVideo(
                url = "https://www.youtube.com/watch?v=$videoId",
                source = "youtube",
                startPositionMs = startMs,
            )
        }
        if (host != "youtu.be" && YT_CHANNEL_PATH_RE.matches(path)) {
            return DirectPlayableLink.DiscoverChannel(url = clean, source = "youtube")
        }
        return null
    }

    if (host == "rumble.com" || host == "m.rumble.com") {
        if (RUMBLE_VIDEO_PATH_RE.matches(path) || RUMBLE_EMBED_PATH_RE.matches(path)) {
            return DirectPlayableLink.DiscoverVideo(
                url = clean,
                source = "rumble",
                startPositionMs = startMs,
            )
        }
        if (RUMBLE_CHANNEL_PATH_RE.matches(path)) {
            return DirectPlayableLink.DiscoverChannel(url = clean, source = "rumble")
        }
        return null
    }

    if (host == "odysee.com" || host == "lbry.tv") {
        val segments = path.trim('/').split('/').filter { it.isNotEmpty() }
        if (segments.size >= 2 && segments[0].startsWith("@")) {
            return DirectPlayableLink.DiscoverVideo(
                url = clean,
                source = "odysee",
                startPositionMs = startMs,
            )
        }
    }

    return null
}
