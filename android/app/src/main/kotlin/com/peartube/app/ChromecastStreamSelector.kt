package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

internal data class CandidateCompatibility(
    val compatible: Boolean,
    val tier: Int,
    val score: Int,
    val height: Int,
    val reason: String = "",
)

/**
 * Device-aware Chromecast stream ranking and compatibility filter.
 * Automatically avoids 4K / HEVC / Dolby Vision / MKV / Atmos / AC3 / WebM releases
 * when targeting strict 1080p Chromecasts (e.g. 2nd-gen Chromecast: H.264/AAC MP4 <= 1080p).
 */
internal object ChromecastStreamSelector {
    private val heightRegex = Regex("""\b(2160|1440|1080|720|576|480|360)p\b""", RegexOption.IGNORE_CASE)

    fun extractHeight(candidate: ExternalCandidate): Int {
        for (raw in listOf(candidate.resolution, candidate.quality, candidate.title, candidate.filename)) {
            val low = raw.lowercase(Locale.ROOT)
            if (low.isBlank()) continue
            heightRegex.find(low)?.groupValues?.getOrNull(1)?.toIntOrNull()?.let { return it }
            if ("4k" in low || "uhd" in low) return 2160
        }
        return 0
    }

    fun inferContainer(candidate: ExternalCandidate): String {
        val name = candidate.filename.ifBlank { candidate.title }.trim().lowercase(Locale.ROOT)
        return when {
            name.endsWith(".mp4") || name.endsWith(".m4v") -> "mp4"
            name.endsWith(".mkv") -> "mkv"
            name.endsWith(".webm") -> "webm"
            name.endsWith(".ts") || name.endsWith(".m2ts") || name.endsWith(".m3u8") -> "hls"
            name.endsWith(".avi") -> "avi"
            else -> ""
        }
    }

    fun inferVideoCodec(candidate: ExternalCandidate): String {
        val text = listOf(candidate.codec, candidate.title, candidate.filename, candidate.badges.joinToString(" "))
            .joinToString(" ")
            .lowercase(Locale.ROOT)
        return when {
            Regex("""\b(av1|av01)\b""").containsMatchIn(text) -> "av1"
            Regex("""\b(hevc|h\.?265|x265|dvhe|dvh1)\b""").containsMatchIn(text) -> "hevc"
            Regex("""\bvp9\b""").containsMatchIn(text) -> "vp9"
            Regex("""\bvp8\b""").containsMatchIn(text) -> "vp8"
            Regex("""\b(h\.?264|x264|avc)\b""").containsMatchIn(text) -> "h264"
            else -> ""
        }
    }

    fun inferAudioCodec(candidate: ExternalCandidate): String {
        val text = listOf(candidate.audio, candidate.title, candidate.filename, candidate.badges.joinToString(" "))
            .joinToString(" ")
            .lowercase(Locale.ROOT)
        return when {
            Regex("""\b(truehd|mlp)\b""").containsMatchIn(text) -> "truehd"
            Regex("""\b(dts|dts-hd|dtshd|dts-x)\b""").containsMatchIn(text) -> "dts"
            Regex("""\b(eac3|e-ac-3|ddp(?:[257]\.?[01])?|dd\+|atmos)\b""").containsMatchIn(text) -> "eac3"
            Regex("""\b(ac3|ac-3|dd[257]\.?[01])\b""").containsMatchIn(text) -> "ac3"
            Regex("""\bopus\b""").containsMatchIn(text) -> "opus"
            Regex("""\bflac\b""").containsMatchIn(text) -> "flac"
            Regex("""\baac(?:[257]\.?[01])?\b""").containsMatchIn(text) -> "aac"
            Regex("""\bmp3\b""").containsMatchIn(text) -> "mp3"
            else -> ""
        }
    }

    private fun isLowQualityCam(candidate: ExternalCandidate): Boolean {
        val text = listOf(candidate.source, candidate.quality, candidate.title, candidate.filename)
            .joinToString(" ")
            .lowercase(Locale.ROOT)
        return Regex("""\b(cam|camrip|hdcam|hdts|telesync|telecine)\b""").containsMatchIn(text)
    }

    fun hasHdrOrDv(candidate: ExternalCandidate): Boolean {
        val text = listOf(candidate.hdr, candidate.title, candidate.filename, candidate.badges.joinToString(" "))
            .joinToString(" ")
            .lowercase(Locale.ROOT)
        return Regex("""\b(dv|dovi|dolby\.?vision|hdr|hdr10|hdr10\+|hdr10plus|hlg)\b""").containsMatchIn(text)
    }

    fun evaluateCandidate(candidate: ExternalCandidate, profile: ChromecastProfile): CandidateCompatibility {
        if (!candidate.playable || candidate.rejected) {
            return CandidateCompatibility(false, 0, Int.MIN_VALUE, 0, "Not playable")
        }
        val maxH = profile.maxHeight.coerceAtLeast(480)
        val height = extractHeight(candidate)
        if (height > maxH) {
            return CandidateCompatibility(false, 0, Int.MIN_VALUE, height, "Exceeds ${maxH}p limit")
        }

        val allowedVideo = profile.effectiveVideo
        val allowedAudio = profile.effectiveAudio
        val allowedContainers = profile.effectiveContainers
        val strict = profile.isStrictLegacy

        val vcodec = inferVideoCodec(candidate)
        if (vcodec.isNotEmpty() && allowedVideo.isNotEmpty() && vcodec !in allowedVideo) {
            return CandidateCompatibility(false, 0, Int.MIN_VALUE, height, "Unsupported video codec $vcodec")
        }
        if (strict && hasHdrOrDv(candidate)) {
            return CandidateCompatibility(false, 0, Int.MIN_VALUE, height, "HDR/Dolby Vision unsupported")
        }

        val container = inferContainer(candidate)
        if (container.isNotEmpty() && allowedContainers.isNotEmpty() && container !in allowedContainers) {
            return CandidateCompatibility(false, 0, Int.MIN_VALUE, height, "Unsupported container .$container")
        }

        val acodec = inferAudioCodec(candidate)
        if (acodec.isNotEmpty() && allowedAudio.isNotEmpty() && acodec !in allowedAudio) {
            return CandidateCompatibility(false, 0, Int.MIN_VALUE, height, "Unsupported audio codec $acodec")
        }

        var score = 0
        val tier = when {
            container == "mp4" && vcodec == "h264" && (acodec == "aac" || acodec == "mp3") -> 3
            container == "mp4" && (vcodec == "h264" || vcodec.isEmpty()) && (acodec.isEmpty() || acodec in allowedAudio) -> 2
            else -> 1
        }
        score += tier * 10_000
        if (candidate.cached) score += 4_000
        if (candidate.providerType.isNotBlank() && !candidate.isP2pMagnet) score += 2_000
        score += when {
            height in 1000..maxH -> 1_500
            height in 700..999 -> 1_100
            height in 400..699 -> 600
            else -> 300
        }
        if (vcodec == "h264") score += 800
        if (container == "mp4") score += 800
        if (acodec == "aac") score += 600
        score += candidate.seeders.coerceAtMost(2_000)
        // Prefer reasonable streaming file sizes over giant remuxes on mobile P2P
        if (candidate.sizeBytes in 1L..(4L * 1024L * 1024L * 1024L)) score += 350
        else if (candidate.sizeBytes > 12L * 1024L * 1024L * 1024L) score -= 400
        if (isLowQualityCam(candidate)) score -= 5_000

        return CandidateCompatibility(true, tier, score, height)
    }

    fun rankCandidatesForChromecast(
        candidates: List<ExternalCandidate>,
        profile: ChromecastProfile,
    ): List<ExternalCandidate> {
        return candidates
            .mapNotNull { cand ->
                val eval = evaluateCandidate(cand, profile)
                if (eval.compatible) cand to eval else null
            }
            .sortedWith(
                compareByDescending<Pair<ExternalCandidate, CandidateCompatibility>> { it.second.score }
                    .thenByDescending { it.first.seeders }
                    .thenByDescending { it.first.score },
            )
            .map { it.first }
    }

    fun isHlsQuality(q: VideoQualityOption): Boolean {
        val cl = q.codec.lowercase(Locale.ROOT)
        val urlLow = (q.directUrl.ifBlank { q.streamUrl }).lowercase(Locale.ROOT)
        return "mpegts" in cl || "mp2t" in cl || "hls" in cl || urlLow.endsWith(".m3u8") || ".m3u8?" in urlLow
    }

    fun parseQualityMediaHints(q: VideoQualityOption): Triple<String, String, String> {
        val cl = q.codec.lowercase(Locale.ROOT)
        val urlLow = (q.directUrl.ifBlank { q.streamUrl }).lowercase(Locale.ROOT)
        val container = when {
            isHlsQuality(q) || urlLow.endsWith(".ts") -> "ts"
            "webm" in cl || "vp9" in cl || "vp8" in cl || urlLow.endsWith(".webm") -> "webm"
            "mkv" in cl || urlLow.endsWith(".mkv") -> "mkv"
            else -> "mp4"
        }
        val vcodec = when {
            "av1" in cl || "av01" in cl -> "av1"
            "hevc" in cl || "h265" in cl || "h.265" in cl -> "hevc"
            "vp9" in cl -> "vp9"
            "vp8" in cl -> "vp8"
            "h264" in cl || "avc" in cl || container == "mp4" || container == "ts" -> "h264"
            else -> ""
        }
        val acodec = when {
            "opus" in cl -> "opus"
            "aac" in cl || container == "mp4" || container == "ts" -> "aac"
            "mp3" in cl -> "mp3"
            else -> ""
        }
        return Triple(container, vcodec, acodec)
    }

    fun selectWatchQualityForChromecast(
        qualities: List<VideoQualityOption>,
        profile: ChromecastProfile,
    ): VideoQualityOption? {
        val maxH = profile.maxHeight.coerceAtLeast(480)
        val allowedContainers = profile.effectiveContainers
        val allowedVideo = profile.effectiveVideo
        val allowedAudio = profile.effectiveAudio

        return qualities
            .filter { q ->
                if (q.streamUrl.isBlank() && q.directUrl.isBlank()) return@filter false
                if (q.height <= 0 || q.height > maxH) return@filter false
                val hls = isHlsQuality(q)
                val (cont, vc, ac) = parseQualityMediaHints(q)
                if (hls && !profile.hls) return@filter false
                if (allowedContainers.isNotEmpty() && cont !in allowedContainers && !(hls && profile.hls)) return@filter false
                if (vc.isNotEmpty() && allowedVideo.isNotEmpty() && vc !in allowedVideo) return@filter false
                if (ac.isNotEmpty() && allowedAudio.isNotEmpty() && ac !in allowedAudio) return@filter false
                true
            }
            .maxWithOrNull(
                compareBy<VideoQualityOption> { q ->
                    val (cont, vc, ac) = parseQualityMediaHints(q)
                    var pts = q.height * 10
                    if (cont == "mp4") pts += 5_000
                    if (vc == "h264") pts += 3_000
                    if (ac == "aac") pts += 2_000
                    if (q.directUrl.startsWith("https://", ignoreCase = true)) pts += 1_000
                    pts
                },
            )
    }

    internal fun normalizeLocalRelayUrl(raw: String): String {
        val s = raw.trim()
        if (s.isEmpty() || s.startsWith("/")) return s
        val parsed = runCatching { java.net.URL(s) }.getOrNull() ?: return s
        val host = parsed.host.lowercase(Locale.ROOT)
        val path = parsed.path.orEmpty()
        val isLocalApi = path.startsWith("/v1/discover/stream/") ||
            path.startsWith("/v1/external/stream/") ||
            path.startsWith("/v1/blob") ||
            path.startsWith("/media/")
        if ((host == "127.0.0.1" || host == "localhost") && isLocalApi) {
            val q = parsed.query?.takeIf { it.isNotEmpty() }?.let { "?$it" }.orEmpty()
            return "$path$q"
        }
        return s
    }

    fun buildChromecastFormatsJson(
        qualities: List<VideoQualityOption>,
        toAbs: (String) -> String,
    ): JSONArray {
        val fmts = JSONArray()
        for (q in qualities) {
            val hls = isHlsQuality(q)
            val rawUrl = if (hls && q.directUrl.startsWith("http", ignoreCase = true)) {
                q.directUrl
            } else {
                q.streamUrl.ifBlank { q.directUrl }
            }
            if (rawUrl.isBlank() || q.height <= 0) continue
            val (cont, vc, ac) = parseQualityMediaHints(q)
            val normalizedRaw = normalizeLocalRelayUrl(rawUrl)
            val absUrl = if (normalizedRaw.startsWith("/")) toAbs(normalizedRaw) else normalizedRaw
            val obj = JSONObject()
                .put("url", absUrl)
                .put("container", cont)
                .put("vcodec", vc)
                .put("acodec", ac)
                .put("height", q.height)
                .put("hls", hls)
                .put("muxed", (cont == "mp4" || cont == "ts") && vc.isNotEmpty() && ac.isNotEmpty())
            val normalizedDirect = normalizeLocalRelayUrl(q.directUrl)
            if (normalizedDirect.startsWith("http://", ignoreCase = true) ||
                normalizedDirect.startsWith("https://", ignoreCase = true)
            ) {
                obj.put("directUrl", normalizedDirect)
            }
            fmts.put(obj)
        }
        return fmts
    }
}
