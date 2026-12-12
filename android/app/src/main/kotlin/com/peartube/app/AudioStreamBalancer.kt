package com.peartube.app

import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Streaming audio providers managed by [AudioStreamBalancer].
 */
enum class AudioStreamSource(val id: String, val label: String) {
    YOUTUBE("youtube", "YouTube"),
    HOME_RELAY("home_relay", "Home Relay"),
    BANDCAMP("bandcamp", "Bandcamp"),
    SOUNDCLOUD("soundcloud", "SoundCloud"),
    AUDIUS("audius", "Audius"),
    ODYSEE("odysee", "Odysee"),
    ;

    companion object {
        fun fromId(id: String): AudioStreamSource? =
            entries.firstOrNull { it.id.equals(id.trim(), ignoreCase = true) }

        /**
         * Third-party text-search fallback sources that are disabled for original-track
         * resolution so PearTube never plays a cover, stem, click track, or remix while
         * claiming to play the original recording.
         */
        val DISABLED_FALLBACK_SOURCE_IDS: Set<String> = setOf(
            BANDCAMP.id,
            SOUNDCLOUD.id,
            AUDIUS.id,
            ODYSEE.id,
        )
    }
}

/**
 * Health-tracked circuit breaker for external audio streams (YouTube and Home Relay).
 *
 * Prevents hammering YouTube's InnerTube `/player` API when an egress IP is bot-checked,
 * routes to the user's configured Home Relay when available, and recovers once cooldowns expire.
 */
internal object AudioStreamBalancer {
    private data class SourceHealth(
        val cooldownUntilMs: Long = 0L,
        val consecutiveFailures: Int = 0,
        val successCount: Long = 0L,
        val botBlocked: Boolean = false,
        val lastReason: String? = null,
    )

    internal const val YT_BOT_COOLDOWN_MS = 5 * 60_000L
    internal const val HOME_RELAY_UNAVAILABLE_COOLDOWN_MS = 2 * 60_000L
    private const val BASE_FAILURE_COOLDOWN_MS = 30_000L
    private const val MAX_FAILURE_COOLDOWN_MS = 5 * 60_000L

    private val health = ConcurrentHashMap<AudioStreamSource, SourceHealth>()
    private val lastProbeAtMs = AtomicLong(0L)

    fun isAvailable(
        source: AudioStreamSource,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        val state = health[source] ?: return true
        return nowMs >= state.cooldownUntilMs
    }

    fun isYouTubeBotBlocked(nowMs: Long = System.currentTimeMillis()): Boolean {
        val state = health[AudioStreamSource.YOUTUBE] ?: return false
        return state.botBlocked && nowMs < state.cooldownUntilMs
    }

    fun recordSuccess(source: AudioStreamSource) {
        health.compute(source) { _, prev ->
            SourceHealth(
                cooldownUntilMs = 0L,
                consecutiveFailures = 0,
                successCount = (prev?.successCount ?: 0L) + 1L,
                botBlocked = false,
                lastReason = null,
            )
        }
    }

    fun recordBotBlocked(
        source: AudioStreamSource = AudioStreamSource.YOUTUBE,
        nowMs: Long = System.currentTimeMillis(),
        reason: String? = "bot check",
    ) {
        health.compute(source) { _, prev ->
            SourceHealth(
                cooldownUntilMs = nowMs + YT_BOT_COOLDOWN_MS,
                consecutiveFailures = (prev?.consecutiveFailures ?: 0) + 1,
                successCount = prev?.successCount ?: 0L,
                botBlocked = true,
                lastReason = reason,
            )
        }
    }

    fun recordFailure(
        source: AudioStreamSource,
        nowMs: Long = System.currentTimeMillis(),
        reason: String? = null,
        immediateCooldownMs: Long? = null,
    ) {
        health.compute(source) { _, prev ->
            val failures = (prev?.consecutiveFailures ?: 0) + 1
            val cooldown = when {
                immediateCooldownMs != null -> nowMs + immediateCooldownMs
                source == AudioStreamSource.HOME_RELAY -> nowMs + HOME_RELAY_UNAVAILABLE_COOLDOWN_MS
                failures >= 2 -> {
                    val shift = (failures - 2).coerceAtMost(4)
                    val dur = (BASE_FAILURE_COOLDOWN_MS shl shift).coerceAtMost(MAX_FAILURE_COOLDOWN_MS)
                    nowMs + dur
                }
                else -> prev?.cooldownUntilMs ?: 0L
            }
            SourceHealth(
                cooldownUntilMs = cooldown,
                consecutiveFailures = failures,
                successCount = prev?.successCount ?: 0L,
                botBlocked = prev?.botBlocked == true && nowMs < cooldown,
                lastReason = reason,
            )
        }
    }

    fun clearCooldowns() {
        health.clear()
        lastProbeAtMs.set(0L)
    }
}

/**
 * Strict symmetric artist/title/duration relevance check used when mapping metadata-only
 * tracks (no `videoId`) onto YouTube Music / YouTube search results so obscure tracks never
 * resolve to stems, click tracks, remixes, mashups, or covers.
 */
internal object TrackMatchVerifier {
    private val STOP_WORDS = setOf(
        "the", "and", "for", "with", "feat", "ft", "featuring", "official", "audio",
        "video", "music", "lyric", "lyrics", "hd", "hq", "4k", "remaster", "remastered",
        "version", "explicit", "clean", "topic", "vevo", "records", "album",
    )

    private val TITLE_NOISE_WORDS = setOf(
        "the", "a", "an", "and", "of", "feat", "ft", "featuring", "official", "audio",
        "video", "music", "lyric", "lyrics", "hd", "hq", "4k", "remaster", "remastered",
        "version", "explicit", "clean", "topic", "vevo", "records", "album",
    )

    private val PART_TOKENS = setOf(
        "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "pt", "part",
    )

    private val UNWANTED_VARIANT_MARKERS = listOf(
        "drum solo", "drum cover", "guitar cover", "bass cover", "piano cover", "vocal cover",
        "cover", "covers", "karaoke", "instrumental", "instrumentals",
        "stems", "stem", "clicktrack", "click track", "backing track", "multitrack",
        "acapella", "a cappella", "tutorial", "how to play", "lesson", "reaction",
        "nightcore", "sped up", "slowed", "8d audio", "8-bit", "8 bit", "lullaby",
        "remix", "remixes", "remixed", "re-mix", "re mix", "rework", "reworked",
        "beat edit", "club mix", "dub mix", "vip mix", "extended mix", "radio edit",
        "bootleg", "flip",
        "mashup", "medley", "parody", "tribute", "full album", "live", "concert",
        "unplugged", "acoustic", "demo", "demos", "reprise", "excerpt", "preview",
        "snippet", "teaser", "orchestral", "symphonic", "string quartet", "lo-fi", "lofi",
    )

    private val NOISE_PARENS_RE = Regex(
        """[\(\[][^\)\]]*(official|audio|video|lyric|remaster|explicit|clean|hd|hq|4k|feat\.?|ft\.?)[^\)\]]*[\)\]]""",
        RegexOption.IGNORE_CASE,
    )

    private val TOKEN_SPLIT_RE = Regex("""[^\p{L}\p{N}]+""")

    private val TITLE_SEPARATORS = listOf(" - ", " – ", " — ", " | ", ": ")

    private val PART_LABEL_RE = Regex(
        """\b(part|pt|i|ii|iii|iv|v|vi|vii|viii|ix|x)\b""",
        RegexOption.IGNORE_CASE,
    )

    private fun stripNoiseParens(raw: String): String =
        NOISE_PARENS_RE.replace(raw) { m ->
            if (PART_LABEL_RE.containsMatchIn(m.value)) m.value else " "
        }

    internal fun cleanTitleForQuery(rawTitle: String): String {
        val stripped = stripNoiseParens(rawTitle).trim()
        return stripped.replace(Regex("""\s+"""), " ")
    }

    private fun isNonAscii(tok: String): Boolean = tok.any { it.code > 0x7F }

    internal fun meaningfulTokens(raw: String): List<String> {
        val cleaned = stripNoiseParens(raw.lowercase(Locale.ROOT))
        val allTokens = TOKEN_SPLIT_RE.split(cleaned).map { it.trim() }.filter { it.isNotEmpty() }
        val filtered = allTokens
            .filter { tok ->
                tok !in STOP_WORDS &&
                    (tok.length >= 2 || tok.all { it.isDigit() } || isNonAscii(tok))
            }
            .distinct()
        return filtered.ifEmpty { allTokens.distinct() }
    }

    private fun isPartOrNumberToken(tok: String): Boolean =
        tok.isNotEmpty() && (tok.all { it.isDigit() } || tok in PART_TOKENS)

    private fun titleTokensAndParts(raw: String): Pair<List<String>, List<String>> {
        val cleaned = stripNoiseParens(raw.lowercase(Locale.ROOT))
        val allTokens = TOKEN_SPLIT_RE.split(cleaned).map { it.trim() }.filter { it.isNotEmpty() }
        val out = ArrayList<String>()
        val seen = HashSet<String>()
        val parts = ArrayList<String>()
        for (idx in allTokens.indices) {
            val tok = allTokens[idx]
            val prevIsPartLabel = idx > 0 && (allTokens[idx - 1] == "part" || allTokens[idx - 1] == "pt")
            val isPart = isPartOrNumberToken(tok) ||
                (prevIsPartLabel && tok.length == 1 && tok[0].isLetter())
            if (!isPart && tok in TITLE_NOISE_WORDS) continue
            if (tok.length >= 2 || tok.all { it.isDigit() } || isNonAscii(tok) || isPart) {
                if (isPart) parts.add(tok)
                if (seen.add(tok)) out.add(tok)
            }
        }
        if (out.isEmpty()) {
            for (tok in allTokens) {
                if (seen.add(tok)) out.add(tok)
            }
        }
        return out to parts
    }

    private fun stripArtistFromCandTitle(candTitle: String, artistTokens: List<String>): String {
        if (artistTokens.isEmpty()) return candTitle
        for (sep in TITLE_SEPARATORS) {
            val idx = candTitle.indexOf(sep)
            if (idx <= 0) continue
            val left = candTitle.substring(0, idx)
            val right = candTitle.substring(idx + sep.length)
            // Compare all alphanumeric tokens (including single-letter numerals like I/V/X) so
            // compound segments like "Bach: Suite I" or "Bach: I" are never stripped as artist text.
            val leftToks = TOKEN_SPLIT_RE.split(stripNoiseParens(left.lowercase(Locale.ROOT)))
                .map { it.trim() }
                .filter { it.isNotEmpty() }
            val leftIsArtist = leftToks.isNotEmpty() &&
                leftToks.size == artistTokens.size &&
                artistTokens.all { it in leftToks }
            if (leftIsArtist && right.trim().isNotEmpty()) {
                return right.trim()
            }
            val rightToks = TOKEN_SPLIT_RE.split(stripNoiseParens(right.lowercase(Locale.ROOT)))
                .map { it.trim() }
                .filter { it.isNotEmpty() }
            val rightIsArtist = rightToks.isNotEmpty() &&
                rightToks.size == artistTokens.size &&
                artistTokens.all { it in rightToks }
            if (rightIsArtist && left.trim().isNotEmpty()) {
                return left.trim()
            }
        }
        return candTitle
    }

    private fun containsWordPhrase(haystack: String, phrase: String): Boolean {
        var start = 0
        while (start <= haystack.length - phrase.length) {
            val idx = haystack.indexOf(phrase, start)
            if (idx < 0) return false
            val beforeOk = idx == 0 || !haystack[idx - 1].isLetterOrDigit()
            val end = idx + phrase.length
            val afterOk = end == haystack.length || !haystack[end].isLetterOrDigit()
            if (beforeOk && afterOk) return true
            start = end
        }
        return false
    }

    fun isStrongMatch(
        targetArtist: String,
        targetTitle: String,
        candArtist: String,
        candTitle: String,
        candDurationSec: Int = 0,
        expectedDurationSec: Int = 0,
    ): Boolean {
        val tTitle = targetTitle.trim()
        val tArtist = targetArtist.trim()
        val cTitle = candTitle.trim()
        val cArtist = candArtist.trim()
        if (cTitle.isEmpty()) return false

        // Duration guard: reject short snippets and huge mixes.
        if (candDurationSec > 0) {
            val minFloor = if (expectedDurationSec in 1..60) 15 else 45
            val minDur = if (expectedDurationSec > 60) {
                maxOf(Math.round(expectedDurationSec * 0.65).toInt(), minFloor)
            } else {
                minFloor
            }
            if (candDurationSec < minDur) return false
            if (expectedDurationSec > 0) {
                val maxDur = maxOf(Math.round(expectedDurationSec * 1.45).toInt(), expectedDurationSec + 60)
                if (candDurationSec > maxDur) return false
            } else if (candDurationSec > 900) {
                return false
            }
        }

        val combinedTargetLow = "$tArtist $tTitle".lowercase(Locale.ROOT)
        val combinedCandLow = "$cArtist $cTitle".lowercase(Locale.ROOT)

        // Reject covers, stems, click tracks, remixes, beat edits, mashups, karaoke, live unless requested.
        for (marker in UNWANTED_VARIANT_MARKERS) {
            if (containsWordPhrase(combinedCandLow, marker) && !containsWordPhrase(combinedTargetLow, marker)) {
                return false
            }
        }

        // 1. Artist check: verify primary artist tokens against candidate artist metadata when
        // present so a third-party uploader titled "Target Artist - Song" cannot pass.
        val primaryArtist = ExternalDiscoveryApi.extractPrimaryArtist(tArtist).ifBlank { tArtist }
        val artistTokens = meaningfulTokens(primaryArtist)
        if (artistTokens.isNotEmpty()) {
            val artistHaystack = stripNoiseParens(cArtist.ifEmpty { combinedCandLow }.lowercase(Locale.ROOT))
            val isSingleLetterArtist = artistTokens.size == 1 && artistTokens[0].length == 1
            if (isSingleLetterArtist) {
                val targetTok = artistTokens[0]
                val exactSegmentHit = artistHaystack.split(',', '&', '/', ';', '•', '·').any { seg ->
                    val toks = TOKEN_SPLIT_RE.split(seg).map { it.trim() }.filter { it.isNotEmpty() }
                    toks.size == 1 && toks[0] == targetTok
                }
                if (!exactSegmentHit) return false
            } else {
                val candArtistTokens = TOKEN_SPLIT_RE.split(artistHaystack)
                    .map { it.trim() }
                    .filter { it.isNotEmpty() }
                    .toSet()
                val hits = artistTokens.count { it in candArtistTokens }
                val required = if (artistTokens.size <= 3) artistTokens.size else ((artistTokens.size * 3) + 3) / 4
                if (hits < required) return false
            }
        }

        // 2. Symmetric title verification against candidate title only.
        val strippedTargetTitle = stripArtistFromCandTitle(tTitle, artistTokens)
        val (targetTitleTokens, targetParts) = titleTokensAndParts(strippedTargetTitle)
        if (targetTitleTokens.isEmpty()) return false
        val strippedCandTitle = stripArtistFromCandTitle(cTitle, artistTokens)
        val (candTitleTokensList, rawCandParts) = titleTokensAndParts(strippedCandTitle)
        val artistTokenSet = artistTokens.toSet()
        val targetTitleSet = targetTitleTokens.toSet()
        val candPartsSet = rawCandParts.toSet()
        val candTitleTokens = candTitleTokensList
            .filter { it in targetTitleSet || it in candPartsSet || it !in artistTokenSet }
            .toSet()
        if (candTitleTokens.isEmpty()) return false

        if (targetParts != rawCandParts) return false

        val titleHits = targetTitleTokens.count { it in candTitleTokens }
        val requiredTitleHits = if (targetTitleTokens.size <= 4) {
            targetTitleTokens.size
        } else {
            ((targetTitleTokens.size * 85) + 99) / 100
        }
        if (titleHits < requiredTitleHits) return false

        val extraTitleTokens = candTitleTokens.count { it !in targetTitleSet }
        val maxExtraTitle = when (targetTitleTokens.size) {
            in 0..2 -> 0
            in 3..4 -> 1
            else -> (targetTitleTokens.size / 5).coerceIn(1, 2)
        }
        return extraTitleTokens <= maxExtraTitle
    }
}
