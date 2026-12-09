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
 * Strict artist/title/duration relevance check used across YouTube fallback, SoundCloud,
 * Audius, and Odysee so obscure tracks never silently resolve to unrelated songs or covers.
 */
internal object TrackMatchVerifier {
    private val STOP_WORDS = setOf(
        "the", "and", "for", "with", "feat", "ft", "featuring", "official", "audio",
        "video", "music", "lyric", "lyrics", "hd", "hq", "4k", "remaster", "remastered",
        "version", "edit", "explicit", "clean", "topic", "vevo", "records", "album",
    )

    private val UNWANTED_VARIANT_MARKERS = listOf(
        "drum solo", "drum cover", "guitar cover", "bass cover", "piano cover", "vocal cover",
        "karaoke", "instrumental", "tutorial", "how to play", "lesson", "reaction",
        "nightcore", "sped up", "slowed", "8d audio", "remix", "mashup", "tribute",
        "full album", "live @", "live at ", "concert", "unplugged", "acoustic cover",
    )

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

        // Duration guard: reject short snippets (< 45s unless target is short) and huge mixes.
        if (candDurationSec > 0) {
            val minDur = if (expectedDurationSec in 1..60) 15 else 45
            if (candDurationSec < minDur) return false
            if (expectedDurationSec > 0) {
                val maxDur = maxOf(expectedDurationSec * 2 + 60, expectedDurationSec + 300)
                if (candDurationSec > maxDur) return false
            } else if (candDurationSec > 900) {
                return false
            }
        }

        val combinedTargetLow = "$tArtist $tTitle".lowercase(Locale.ROOT)
        val combinedCandLow = "$cArtist $cTitle".lowercase(Locale.ROOT)

        // Reject covers, drum solos, remixes, karaoke, tutorials unless the user asked for one.
        for (marker in UNWANTED_VARIANT_MARKERS) {
            if (marker in combinedCandLow && marker !in combinedTargetLow) {
                return false
            }
        }

        val candAllTokens = meaningfulTokens("$cArtist $cTitle").toSet()
        val candTitleTokens = meaningfulTokens(cTitle).toSet()
        if (candAllTokens.isEmpty()) return false

        // 1. Title check: candidate title must cover target title tokens.
        val titleTokens = meaningfulTokens(tTitle)
        if (titleTokens.isNotEmpty()) {
            // Distinguishing numeric tokens (e.g. "1903" in "Paper Planes II: 1903") must match.
            val targetNumbers = titleTokens.filter { it.all(Char::isDigit) && it.length >= 2 }
            if (targetNumbers.any { it !in candAllTokens }) return false

            val hits = titleTokens.count { it in candTitleTokens || it in candAllTokens }
            val required = when {
                titleTokens.size <= 2 -> titleTokens.size
                titleTokens.size == 3 -> 2
                else -> ((titleTokens.size * 3) + 3) / 4 // >= 75%
            }
            if (hits < required) return false
        }

        // 2. Artist check: primary artist tokens must appear in candidate artist or title.
        val primaryArtist = ExternalDiscoveryApi.extractPrimaryArtist(tArtist).ifBlank { tArtist }
        val artistTokens = meaningfulTokens(primaryArtist)
        if (artistTokens.isNotEmpty()) {
            val hits = artistTokens.count { it in candAllTokens }
            val required = if (artistTokens.size <= 2) artistTokens.size else (artistTokens.size + 1) / 2
            if (hits < required) return false
        }

        return true
    }
}
