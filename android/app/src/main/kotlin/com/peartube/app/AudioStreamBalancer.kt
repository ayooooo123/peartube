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
        "remix", "remixes", "remixed", "mixed", "mix", "re-mix", "re mix", "rework", "reworked",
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
        """\b(part|pt|no|op|movement|mvmt|major|minor|sharp|flat|i|ii|iii|iv|v|vi|vii|viii|ix|x)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val NON_YEAR_NUMBER_RE = Regex("""\b(\d+)\b""")

    private fun hasPartOrMovementMarker(text: String): Boolean {
        if ('#' in text || '♯' in text || '♭' in text) return true
        if (PART_LABEL_RE.containsMatchIn(text)) return true
        return NON_YEAR_NUMBER_RE.findAll(text).any { m ->
            val n = m.groupValues[1].toIntOrNull()
            n == null || n !in 1900..2099
        }
    }

    private fun stripNoiseParens(raw: String): String =
        NOISE_PARENS_RE.replace(raw) { m ->
            val low = m.value.lowercase(Locale.ROOT)
            val hasVariantMarker = UNWANTED_VARIANT_MARKERS.any { countWordPhrase(low, it) > 0 }
            if (hasPartOrMovementMarker(m.value) || hasVariantMarker) m.value else " "
        }

    internal fun cleanTitleForQuery(rawTitle: String): String {
        val stripped = stripNoiseParens(rawTitle).trim()
        return stripped.replace(Regex("""\s+"""), " ")
    }

    internal fun meaningfulTokens(raw: String): List<String> {
        val cleaned = stripNoiseParens(raw.lowercase(Locale.ROOT))
        val allTokens = TOKEN_SPLIT_RE.split(cleaned).map { it.trim() }.filter { it.isNotEmpty() }
        // Keep all non-stopword alphanumeric tokens (including single-letter initials such as
        // "V" in "DJ V") so multi-token artists never lose distinguishing letters.
        val filtered = allTokens.filter { it !in STOP_WORDS }.distinct()
        return filtered.ifEmpty { allTokens.distinct() }
    }

    private fun isPartOrNumberToken(tok: String): Boolean =
        tok.isNotEmpty() && (tok.all { it.isDigit() } || tok in PART_TOKENS)

    private fun titleTokensAndParts(raw: String): Pair<List<String>, List<String>> {
        val normalizedKeys = stripNoiseParens(raw)
            .replace("#", " sharp ")
            .replace("♯", " sharp ")
            .replace("♭", " flat ")
        val cleaned = normalizedKeys.lowercase(Locale.ROOT)
        val allTokens = TOKEN_SPLIT_RE.split(cleaned).map { it.trim() }.filter { it.isNotEmpty() }
        val out = ArrayList<String>()
        val seen = HashSet<String>()
        val parts = ArrayList<String>()
        val keyNotes = setOf("a", "b", "c", "d", "e", "f", "g")
        val keyModes = setOf("major", "minor")
        val keyAccidentals = setOf("sharp", "flat")
        for (idx in allTokens.indices) {
            val tok = allTokens[idx]
            val prev = if (idx > 0) allTokens[idx - 1] else null
            val prev2 = if (idx > 1) allTokens[idx - 2] else null
            val next = if (idx + 1 < allTokens.size) allTokens[idx + 1] else null
            val prevIsPartLabel = prev == "part" || prev == "pt"
            val isKeyNote = tok in keyNotes && (prev == "in" || next in keyModes || next in keyAccidentals)
            val isKeyAccidental = tok in keyAccidentals && prev in keyNotes
            val isKeyMode = tok in keyModes && (prev in keyNotes || (prev in keyAccidentals && prev2 in keyNotes))
            val isPart = isPartOrNumberToken(tok) ||
                (prevIsPartLabel && tok.length == 1 && tok[0].isLetter()) ||
                isKeyNote ||
                isKeyAccidental ||
                isKeyMode
            if (!isPart && tok in TITLE_NOISE_WORDS) continue
            if (isPart) parts.add(tok)
            if (seen.add(tok)) out.add(tok)
        }
        if (out.isEmpty()) {
            for (tok in allTokens) {
                if (seen.add(tok)) out.add(tok)
            }
        }
        return out to parts
    }

    private val COLLAB_DELIMS = listOf(
        ",", ";", "•", "·", "&",
        " feat.", " feat ", " ft.", " ft ", " featuring ",
        " with ", " and ", " x ", " / ",
    )

    private fun stripChannelTopicSuffix(raw: String): String {
        val trimmed = raw.trim()
        for (suffix in listOf(" - topic", " – topic", " — topic")) {
            if (trimmed.length > suffix.length && trimmed.endsWith(suffix, ignoreCase = true)) {
                return trimmed.substring(0, trimmed.length - suffix.length).trim()
            }
        }
        return trimmed
    }

    private fun normalizeArtistIdentity(raw: String): String =
        stripNoiseParens(stripChannelTopicSuffix(raw))
            .lowercase(Locale.ROOT)
            .trim()
            .replace(Regex("""\s+"""), " ")

    private fun splitArtistSegments(raw: String, splitTitleSeps: Boolean = false): List<String> {
        var segs = listOf(raw)
        if (splitTitleSeps) {
            for (sep in TITLE_SEPARATORS) {
                val next = ArrayList<String>()
                for (seg in segs) {
                    for (part in seg.split(sep)) {
                        val p = part.trim()
                        if (p.isNotEmpty()) next.add(p)
                    }
                }
                segs = next
            }
        }
        for (delim in COLLAB_DELIMS) {
            val next = ArrayList<String>()
            for (seg in segs) {
                for (part in seg.split(delim)) {
                    val p = part.trim()
                    if (p.isNotEmpty()) next.add(p)
                }
            }
            segs = next
        }
        return segs
    }

    private fun stripArtistFromCandTitle(
        candTitle: String,
        fullArtist: String,
        primaryArtist: String,
        artistTokens: List<String>,
    ): String {
        if (artistTokens.isEmpty()) return candTitle
        fun collectToks(s: String): List<String> =
            TOKEN_SPLIT_RE.split(stripNoiseParens(s.lowercase(Locale.ROOT)))
                .map { it.trim() }
                .filter { it.isNotEmpty() }
        val fullArtistTokens = collectToks(fullArtist)
        val primaryArtistTokens = collectToks(primaryArtist)
        fun matchesArtist(toks: List<String>): Boolean {
            if (toks.isEmpty()) return false
            fun exactMatch(expected: List<String>): Boolean =
                expected.isNotEmpty() && toks.size == expected.size && expected.all { it in toks }
            return exactMatch(fullArtistTokens) ||
                exactMatch(primaryArtistTokens) ||
                exactMatch(artistTokens)
        }
        for (sep in TITLE_SEPARATORS) {
            val idx = candTitle.indexOf(sep)
            if (idx <= 0) continue
            val left = candTitle.substring(0, idx)
            val right = candTitle.substring(idx + sep.length)
            // Compare all alphanumeric tokens (including single-letter numerals like I/V/X) so
            // compound segments like "Bach: Suite I" or "Bach: I" are never stripped as artist text.
            val leftToks = collectToks(left)
            if (matchesArtist(leftToks) && right.trim().isNotEmpty()) {
                return right.trim()
            }
            val rightToks = collectToks(right)
            if (matchesArtist(rightToks) && left.trim().isNotEmpty()) {
                return left.trim()
            }
        }
        return candTitle
    }

    private fun countWordPhrase(haystack: String, phrase: String): Int {
        var count = 0
        var start = 0
        while (start <= haystack.length - phrase.length) {
            val idx = haystack.indexOf(phrase, start)
            if (idx < 0) break
            val beforeOk = idx == 0 || !haystack[idx - 1].isLetterOrDigit()
            val end = idx + phrase.length
            val afterOk = end == haystack.length || !haystack[end].isLetterOrDigit()
            if (beforeOk && afterOk) count++
            start = end
        }
        return count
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

        val targetArtistLow = tArtist.lowercase(Locale.ROOT)
        val candArtistLow = cArtist.lowercase(Locale.ROOT)
        val combinedCandLow = "$cArtist $cTitle".lowercase(Locale.ROOT)

        // 1. Artist check: compare exact whitespace-normalized identity first (preserving
        // punctuation like "AC/DC" and "Simon & Garfunkel" while rejecting "DJ, V" against
        // "DJ V"), then require a matching collaboration segment (exact segment match for
        // single-token primary artists so "Simon & Garfunkel" cannot match "Paul Simon").
        val primaryArtist = ExternalDiscoveryApi.extractPrimaryArtist(tArtist).ifBlank { tArtist }
        val artistTokens = meaningfulTokens(primaryArtist)
        val primaryRawToks = TOKEN_SPLIT_RE.split(stripNoiseParens(primaryArtist.lowercase(Locale.ROOT)))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        val targetArtistId = normalizeArtistIdentity(tArtist)
        if (artistTokens.isNotEmpty()) {
            val candArtistEmpty = cArtist.isEmpty()
            val rawHaystack = if (candArtistEmpty) combinedCandLow else stripChannelTopicSuffix(cArtist)
            val artistHaystack = stripNoiseParens(rawHaystack.lowercase(Locale.ROOT))
            val candArtistId = normalizeArtistIdentity(rawHaystack)
            val exactFullArtist = targetArtistId.isNotEmpty() && candArtistId == targetArtistId
            val isSingleTokenArtist = artistTokens.size == 1
            val required = if (artistTokens.size <= 3) artistTokens.size else ((artistTokens.size * 3) + 3) / 4
            val segmentMatches = exactFullArtist || splitArtistSegments(artistHaystack, candArtistEmpty).any { seg ->
                val toks = TOKEN_SPLIT_RE.split(seg).map { it.trim() }.filter { it.isNotEmpty() }
                if (isSingleTokenArtist) {
                    toks == primaryRawToks || (toks.size == 1 && toks[0] == artistTokens[0])
                } else {
                    val segSet = toks.toSet()
                    artistTokens.count { it in segSet } >= required
                }
            }
            if (!segmentMatches) return false
        }

        // Strip artist prefix from both titles BEFORE checking variant markers so an artist name
        // containing a marker word (e.g. "Little Mix - Black Magic" or
        // "Little Mix feat. Jason Derulo - Secret Love Song") never masks "(Mix)".
        val strippedTargetTitle = stripArtistFromCandTitle(tTitle, tArtist, primaryArtist, artistTokens)
        val strippedCandTitle = stripArtistFromCandTitle(cTitle, tArtist, primaryArtist, artistTokens)
        val strippedTargetLow = strippedTargetTitle.lowercase(Locale.ROOT)
        val strippedCandLow = strippedCandTitle.lowercase(Locale.ROOT)
        for (marker in UNWANTED_VARIANT_MARKERS) {
            val titleUnwanted = countWordPhrase(strippedCandLow, marker) >
                countWordPhrase(strippedTargetLow, marker)
            val artistUnwanted = countWordPhrase(candArtistLow, marker) >
                countWordPhrase(targetArtistLow, marker)
            if (titleUnwanted || artistUnwanted) {
                return false
            }
        }

        // 2. Symmetric title verification against candidate title only.
        val (targetTitleTokens, targetParts) = titleTokensAndParts(strippedTargetTitle)
        if (targetTitleTokens.isEmpty()) return false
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
