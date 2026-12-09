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
    }
}

/**
 * Health-tracked multi-source circuit breaker and load balancer for external audio streams.
 *
 * Prevents hammering YouTube's InnerTube `/player` API when an egress IP is bot-checked,
 * routes around degraded providers automatically, and recovers once cooldowns expire.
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

    /**
     * Returns fallback non-YouTube audio sources ordered by live health (healthy & proven
     * sources first, natural quality order Bandcamp -> SoundCloud -> Audius -> Odysee on ties).
     */
    fun orderedFallbackSources(
        excludeSources: Set<AudioStreamSource> = emptySet(),
        nowMs: Long = System.currentTimeMillis(),
    ): List<AudioStreamSource> {
        val base = listOf(
            AudioStreamSource.BANDCAMP,
            AudioStreamSource.SOUNDCLOUD,
            AudioStreamSource.AUDIUS,
            AudioStreamSource.ODYSEE,
        )
        return base
            .filter { it !in excludeSources && isAvailable(it, nowMs) }
            .sortedWith(
                compareBy<AudioStreamSource> { health[it]?.consecutiveFailures ?: 0 }
                    .thenByDescending { health[it]?.successCount ?: 0L }
                    .thenBy { base.indexOf(it) },
            )
    }

    fun clearCooldowns() {
        health.clear()
        lastProbeAtMs.set(0L)
    }
}

/**
 * Strict symmetric artist/title/duration relevance check used across YouTube fallback, Bandcamp,
 * SoundCloud, Audius, and Odysee so obscure tracks never silently resolve to a different song.
 */
internal object TrackMatchVerifier {
    private val STOP_WORDS = setOf(
        "the", "and", "for", "with", "feat", "ft", "featuring", "official", "audio",
        "video", "music", "lyric", "lyrics", "hd", "hq", "4k", "remaster", "remastered",
        "version", "edit", "explicit", "clean", "topic", "vevo", "records", "album",
    )

    private val TITLE_NOISE_WORDS = setOf(
        "the", "a", "an", "and", "of", "feat", "ft", "featuring", "official", "audio",
        "video", "music", "lyric", "lyrics", "hd", "hq", "4k", "rip", "remaster", "remastered",
        "version", "edit", "explicit", "clean", "topic", "vevo",
    )

    private val ROMAN_OR_PART_TOKENS = setOf(
        "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "pt", "part",
    )

    private val UNWANTED_VARIANT_MARKERS = listOf(
        "drum solo", "drum cover", "guitar cover", "bass cover", "piano cover", "vocal cover",
        "cover", "covers", "karaoke", "instrumental", "instrumentals", "tutorial", "how to play",
        "lesson", "reaction", "nightcore", "sped up", "slowed", "8d audio", "8-bit", "8 bit",
        "lullaby", "remix", "remixes", "mashup", "medley", "parody", "tribute", "full album",
        "live", "concert", "unplugged", "acoustic", "demo", "demos", "reprise", "excerpt",
        "preview", "snippet", "teaser", "orchestral", "symphonic", "string quartet", "lo-fi",
        "lofi",
    )

    private val TITLE_ARTIST_SEPARATORS = listOf(" - ", " – ", " — ", " | ", ": ")

    private val NOISE_PARENS_RE = Regex(
        """[\(\[][^\)\]]*(official|audio|video|lyric|remaster|explicit|clean|hd|hq|4k|feat\.?|ft\.?)[^\)\]]*[\)\]]""",
        RegexOption.IGNORE_CASE,
    )

    private val TOKEN_SPLIT_RE = Regex("""[^a-z0-9]+""")

    internal fun cleanTitleForQuery(rawTitle: String): String {
        val stripped = NOISE_PARENS_RE.replace(rawTitle, " ").trim()
        return stripped.replace(Regex("""\s+"""), " ")
    }

    internal fun meaningfulTokens(raw: String): List<String> {
        val cleaned = NOISE_PARENS_RE.replace(raw.lowercase(Locale.ROOT), " ")
        return TOKEN_SPLIT_RE.split(cleaned)
            .map { it.trim() }
            .filter { tok ->
                tok.isNotEmpty() &&
                    tok !in STOP_WORDS &&
                    (tok.length >= 2 || tok.all { it.isDigit() })
            }
            .distinct()
    }

    private fun isPartOrNumberToken(tok: String): Boolean =
        tok.isNotEmpty() && (tok.all(Char::isDigit) || tok in ROMAN_OR_PART_TOKENS)

    private fun titleTokensAndParts(raw: String): Pair<List<String>, Set<String>> {
        val cleaned = NOISE_PARENS_RE.replace(raw.lowercase(Locale.ROOT), " ")
            .replace("'", "")
            .replace("\u2019", "")
        val rawToks = TOKEN_SPLIT_RE.split(cleaned).map { it.trim() }.filter { it.isNotEmpty() }
        val out = ArrayList<String>(rawToks.size)
        val seen = HashSet<String>(rawToks.size)
        val parts = HashSet<String>()
        for ((idx, tok) in rawToks.withIndex()) {
            if (tok in TITLE_NOISE_WORDS) continue
            val isRomanOne = tok == "i" && idx > 0
            val isPart = isPartOrNumberToken(tok) || isRomanOne
            if (tok.length >= 2 || isPart) {
                val canonical = if (tok == "pt") "part" else tok
                if (isPart) parts.add(canonical)
                if (seen.add(canonical)) out.add(canonical)
            }
        }
        return out to parts
    }

    private fun stripArtistFromCandTitle(candTitle: String, artistTokens: List<String>): String {
        if (artistTokens.isEmpty()) return candTitle
        for (sep in TITLE_ARTIST_SEPARATORS) {
            val idx = candTitle.indexOf(sep)
            if (idx <= 0) continue
            val left = candTitle.substring(0, idx)
            val right = candTitle.substring(idx + sep.length)
            val leftToks = meaningfulTokens(left).toSet()
            val rightToks = meaningfulTokens(right).toSet()
            val leftIsArtist = leftToks.isNotEmpty() &&
                artistTokens.all { it in leftToks } &&
                leftToks.size <= artistTokens.size + 2
            if (leftIsArtist && right.isNotBlank()) return right.trim()
            val rightIsArtist = rightToks.isNotEmpty() &&
                artistTokens.all { it in rightToks } &&
                rightToks.size <= artistTokens.size + 2
            if (rightIsArtist && left.isNotBlank()) return left.trim()
        }
        return candTitle
    }

    private fun containsWordPhrase(haystack: String, phrase: String): Boolean {
        var from = 0
        while (true) {
            val idx = haystack.indexOf(phrase, startIndex = from)
            if (idx < 0) return false
            val beforeOk = idx == 0 || !haystack[idx - 1].isLetterOrDigit()
            val afterIdx = idx + phrase.length
            val afterOk = afterIdx >= haystack.length || !haystack[afterIdx].isLetterOrDigit()
            if (beforeOk && afterOk) return true
            from = afterIdx
            if (from >= haystack.length) return false
        }
    }

    fun isStrongMatch(
        targetArtist: String,
        targetTitle: String,
        candArtist: String,
        candTitle: String,
        candDurationSec: Int = 0,
        expectedDurationSec: Int = 0,
        strictArtistField: Boolean = false,
    ): Boolean {
        val tTitle = targetTitle.trim()
        val tArtist = targetArtist.trim()
        val cTitle = candTitle.trim()
        val cArtist = candArtist.trim()
        if (cTitle.isEmpty()) return false

        // Duration guard: reject short snippets and tracks whose runtime diverges sharply.
        if (candDurationSec > 0) {
            val minFloor = if (expectedDurationSec in 1..60) 15 else 45
            val minDur = if (expectedDurationSec > 60) {
                maxOf(minFloor, kotlin.math.round(expectedDurationSec * 0.65).toInt())
            } else {
                minFloor
            }
            if (candDurationSec < minDur) return false
            if (expectedDurationSec > 0) {
                val maxDur = maxOf(
                    kotlin.math.round(expectedDurationSec * 1.45).toInt(),
                    expectedDurationSec + 60,
                )
                if (candDurationSec > maxDur) return false
            } else if (candDurationSec > 900) {
                return false
            }
        }

        val combinedTargetLow = "$tArtist $tTitle".lowercase(Locale.ROOT)
        val combinedCandLow = "$cArtist $cTitle".lowercase(Locale.ROOT)

        // Reject covers, acoustic/live/demo variants, remixes, karaoke, tributes unless requested.
        for (marker in UNWANTED_VARIANT_MARKERS) {
            if (containsWordPhrase(combinedCandLow, marker) && !containsWordPhrase(combinedTargetLow, marker)) {
                return false
            }
        }

        // 1. Artist check.
        val primaryArtist = ExternalDiscoveryApi.extractPrimaryArtist(tArtist).ifBlank { tArtist }
        val artistTokens = meaningfulTokens(primaryArtist)
        if (artistTokens.isNotEmpty()) {
            if (strictArtistField) {
                val candArtistTokens = meaningfulTokens(cArtist).toSet()
                if (candArtistTokens.isEmpty()) return false
                if (!artistTokens.all { it in candArtistTokens }) return false
                val extraArtist = candArtistTokens.count { it !in artistTokens }
                val maxExtraArtist = if (artistTokens.size <= 1) 0 else 1
                if (extraArtist > maxExtraArtist) return false
            } else {
                val candAllTokens = meaningfulTokens(combinedCandLow).toSet()
                val hits = artistTokens.count { it in candAllTokens }
                val required = if (artistTokens.size <= 3) {
                    artistTokens.size
                } else {
                    (artistTokens.size * 3 + 3) / 4
                }
                if (hits < required) return false
            }
        }

        // 2. Symmetric title check against candidate title ONLY (never satisfied by candArtist).
        val (targetTitleTokens, targetParts) = titleTokensAndParts(tTitle)
        if (targetTitleTokens.isEmpty()) return false
        val strippedCandTitle = stripArtistFromCandTitle(cTitle, artistTokens)
        val (candTitleTokensList, rawCandParts) = titleTokensAndParts(strippedCandTitle)
        val artistTokenSet = artistTokens.toSet()
        val targetTitleSet = targetTitleTokens.toSet()
        val candTitleTokens: Set<String> = if (strictArtistField) {
            candTitleTokensList.toSet()
        } else {
            candTitleTokensList.filterTo(HashSet()) { it in targetTitleSet || it !in artistTokenSet }
        }
        if (candTitleTokens.isEmpty()) return false

        // Part / numeral / year symmetry in BOTH directions ("Paper Planes" != "Paper Planes II: 1903").
        val candParts = rawCandParts.filterTo(HashSet()) { it in candTitleTokens }
        if (targetParts != candParts) return false

        // Forward recall: target -> candidate title.
        val hits = targetTitleTokens.count { it in candTitleTokens }
        val requiredHits = if (targetTitleTokens.size <= 4) {
            targetTitleTokens.size
        } else {
            (targetTitleTokens.size * 85 + 99) / 100
        }
        if (hits < requiredHits) return false

        // Reverse precision: guard against extra content words turning a short title into another song.
        val extraTitleTokens = candTitleTokens.count { it !in targetTitleSet }
        val maxExtraTitle = when (targetTitleTokens.size) {
            in 0..2 -> 0
            in 3..4 -> 1
            else -> (targetTitleTokens.size / 5).coerceIn(1, 2)
        }
        if (extraTitleTokens > maxExtraTitle) return false

        return true
    }
}
