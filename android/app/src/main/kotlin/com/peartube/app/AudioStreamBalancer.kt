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
        "stems", "stem", "clicktrack", "click track", "backing track", "multitrack", "multi track",
        "acapella", "a cappella", "a capella", "vocals only", "vocal only", "drumless",
        "tutorial", "how to play", "lesson", "reaction",
        "nightcore", "night core", "sped up", "slowed", "8d audio", "8 bit", "lullaby",
        "remix", "remixes", "remixed", "re mixed", "mixed", "mix", "re mix", "rework", "reworked",
        "re work", "re worked", "beat edit", "club mix", "dub mix", "vip mix", "extended mix",
        "radio edit", "bootleg", "boot leg", "flip",
        "mashup", "mash up", "medley", "parody", "tribute", "full album", "live", "concert",
        "unplugged", "acoustic", "demo", "demos", "reprise", "excerpt", "preview",
        "snippet", "teaser", "orchestral", "symphonic", "string quartet", "lo fi", "lofi",
    )

    private val NOISE_PARENS_RE = Regex(
        """[\(\[][^\)\]]*[\)\]]""",
    )
    private val EDITION_ALLOWLIST = setOf(
        "official", "audio", "video", "music", "lyric", "lyrics", "visualizer",
        "remaster", "remastered", "explicit", "clean", "hd", "hq", "4k",
        "version", "album", "single", "digital", "standard", "edition", "deluxe",
        "stereo", "mono", "topic", "vevo",
    )

    private val TOKEN_SPLIT_RE = Regex("""[^\p{L}\p{N}]+""")

    private val TITLE_SEPARATORS = listOf(" - ", " – ", " — ", " | ", ": ")

    private fun normalizePhraseSpace(raw: String): String =
        TOKEN_SPLIT_RE.split(raw.lowercase(Locale.ROOT))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .joinToString(" ")

    private fun isEditionYearToken(tok: String): Boolean =
        tok.length == 4 && tok.all { it.isDigit() } && (tok.toIntOrNull() in 1900..2099)

    private fun stripNoiseParens(raw: String): String =
        NOISE_PARENS_RE.replace(raw) { m ->
            val inner = m.value.substring(1, m.value.length - 1)
            if ('#' in inner || '♯' in inner || '♭' in inner) return@replace m.value
            val toks = normalizePhraseSpace(inner).split(" ").filter { it.isNotEmpty() }
            val allAllowlisted = toks.isNotEmpty() && toks.all { t ->
                t in EDITION_ALLOWLIST || isEditionYearToken(t)
            }
            if (allAllowlisted) " " else m.value
        }

    private fun remainingParenQualifiers(raw: String): List<List<String>> {
        val cleaned = stripNoiseParens(raw)
        val out = ArrayList<List<String>>()
        for (m in NOISE_PARENS_RE.findAll(cleaned)) {
            val inner = m.value.substring(1, m.value.length - 1)
            val normalizedKeys = inner
                .replace("#", " sharp ")
                .replace("♯", " sharp ")
                .replace("♭", " flat ")
            val toks = normalizePhraseSpace(normalizedKeys)
                .split(" ")
                .filter { it.isNotEmpty() && it !in EDITION_ALLOWLIST && !isEditionYearToken(it) }
            if (toks.isNotEmpty()) out.add(toks)
        }
        return out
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

    private val PRIMARY_ARTIST_DELIMS = listOf(
        ",", ";", "•", "·",
        " feat.", " feat ", " ft.", " ft ", " featuring ",
        " with ", " x ", " / ",
    )
    private val COLLAB_EXTRA_DELIMS = listOf(" and ", "&")

    private val FEATURING_DELIMS = listOf(
        " feat.", " feat ", " ft.", " ft ", " featuring ", " with ",
    )

    private fun extractCoreArtist(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val low = trimmed.lowercase(Locale.ROOT)
        val earliest = FEATURING_DELIMS
            .mapNotNull { sep -> low.indexOf(sep).takeIf { it >= 1 } }
            .minOrNull()
        if (earliest != null) {
            val head = trimmed.substring(0, earliest).trim()
            if (head.isNotEmpty()) return head
        }
        return trimmed
    }

    private fun extractPrimaryArtistForMatch(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val low = trimmed.lowercase(Locale.ROOT)
        val earliest = PRIMARY_ARTIST_DELIMS
            .mapNotNull { sep -> low.indexOf(sep).takeIf { it >= 1 } }
            .minOrNull()
        if (earliest != null) {
            val head = trimmed.substring(0, earliest).trim()
            if (head.isNotEmpty()) return head
        }
        return trimmed
    }

    private fun stripChannelTopicSuffix(raw: String): String {
        val trimmed = raw.trim()
        for (suffix in listOf(" - topic", " – topic", " — topic")) {
            if (trimmed.length > suffix.length && trimmed.endsWith(suffix, ignoreCase = true)) {
                return trimmed.substring(0, trimmed.length - suffix.length).trim()
            }
        }
        return trimmed
    }

    private fun stripTrailingChannelSuffixes(raw: String, targetNorm: String): String {
        var s = stripChannelTopicSuffix(raw)
            .lowercase(Locale.ROOT)
            .trim()
            .replace(Regex("""\s+"""), " ")
        val suffixes = listOf(" topic", " official", " vevo", " music", " records")
        while (true) {
            var stripped = false
            for (suffix in suffixes) {
                if (s.endsWith(suffix) && s.length > suffix.length && !targetNorm.endsWith(suffix)) {
                    s = s.substring(0, s.length - suffix.length).trimEnd()
                    stripped = true
                    break
                }
            }
            if (!stripped) break
        }
        return s
    }

    private fun normalizeArtistIdentity(raw: String): String =
        stripChannelTopicSuffix(raw)
            .lowercase(Locale.ROOT)
            .trim()
            .replace(Regex("""\s+"""), " ")

    private fun splitArtistSegments(
        raw: String,
        splitTitleSeps: Boolean = false,
        splitAmpersand: Boolean = true,
    ): List<String> {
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
        for (delim in PRIMARY_ARTIST_DELIMS) {
            val next = ArrayList<String>()
            for (seg in segs) {
                for (part in seg.split(delim)) {
                    val p = part.trim()
                    if (p.isNotEmpty()) next.add(p)
                }
            }
            segs = next
        }
        if (splitAmpersand) {
            for (delim in COLLAB_EXTRA_DELIMS) {
                val next = ArrayList<String>()
                for (seg in segs) {
                    for (part in seg.split(delim)) {
                        val p = part.trim()
                        if (p.isNotEmpty()) next.add(p)
                    }
                }
                segs = next
            }
        }
        return segs
    }

    private fun matchesCoreCredits(
        candSegs: List<String>,
        coreTargetSegs: List<String>,
        exactLen: Boolean,
    ): Boolean {
        if (coreTargetSegs.isEmpty()) return false
        if (exactLen && candSegs.size != coreTargetSegs.size) return false
        val used = BooleanArray(candSegs.size)
        for (tSeg in coreTargetSegs) {
            var matchedIdx = -1
            for (i in candSegs.indices) {
                if (!used[i] && stripTrailingChannelSuffixes(candSegs[i], tSeg) == tSeg) {
                    matchedIdx = i
                    break
                }
            }
            if (matchedIdx < 0) return false
            used[matchedIdx] = true
        }
        return true
    }

    private fun inferArtistFromTitle(
        candTitle: String,
        targetArtistId: String,
        coreTargetSegs: List<String>,
    ): String {
        val cleanedTitle = stripNoiseParens(candTitle)
        fun sideMatches(side: String): Boolean {
            val sideId = normalizeArtistIdentity(side)
            if (targetArtistId.isNotEmpty() && (
                    sideId == targetArtistId ||
                        stripTrailingChannelSuffixes(sideId, targetArtistId) == targetArtistId
                    )
            ) {
                return true
            }
            val segs = splitArtistSegments(side.lowercase(Locale.ROOT), false, true)
            return matchesCoreCredits(segs, coreTargetSegs, exactLen = false)
        }
        for (sep in TITLE_SEPARATORS) {
            val idx = cleanedTitle.indexOf(sep)
            if (idx <= 0) continue
            val left = cleanedTitle.substring(0, idx)
            val right = cleanedTitle.substring(idx + sep.length)
            if (sideMatches(left)) return left.trim()
            if (sideMatches(right)) return right.trim()
        }
        return ""
    }

    private fun stripArtistFromCandTitle(
        candTitle: String,
        fullArtist: String,
        primaryArtist: String,
        coreTargetSegs: List<String>,
    ): String {
        val fullArtistId = normalizeArtistIdentity(fullArtist)
        val primaryArtistId = normalizeArtistIdentity(primaryArtist)
        if (fullArtistId.isEmpty() && primaryArtistId.isEmpty() && coreTargetSegs.isEmpty()) {
            return candTitle
        }
        fun matchesArtist(rawSeg: String): Boolean {
            val segId = normalizeArtistIdentity(rawSeg)
            val cleanedSegId = normalizeArtistIdentity(stripNoiseParens(rawSeg))
            if ((fullArtistId.isNotEmpty() && (segId == fullArtistId || cleanedSegId == fullArtistId)) ||
                (primaryArtistId.isNotEmpty() && (segId == primaryArtistId || cleanedSegId == primaryArtistId))
            ) {
                return true
            }
            val segSegs = splitArtistSegments(cleanedSegId, false, true)
            return matchesCoreCredits(segSegs, coreTargetSegs, exactLen = true)
        }
        for (sep in TITLE_SEPARATORS) {
            val idx = candTitle.indexOf(sep)
            if (idx <= 0) continue
            val left = candTitle.substring(0, idx)
            val right = candTitle.substring(idx + sep.length)
            // Preserve punctuation in artist-segment matching so "+44" never strips "44 - ...",
            // and never strip a right-hand suffix that matches an unwanted variant marker
            // (e.g. band "Live" must not strip "- Live" from "Lightning Crashes - Live").
            if (matchesArtist(left) && right.trim().isNotEmpty()) {
                return right.trim()
            }
            val rightNorm = normalizePhraseSpace(right)
            val rightIsVariantMarker = UNWANTED_VARIANT_MARKERS.any { countWordPhrase(rightNorm, it) > 0 }
            if (!rightIsVariantMarker && matchesArtist(right) && left.trim().isNotEmpty()) {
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

        // 1. Artist check: when artist metadata is absent, require single-segment inference from
        // the title so credits cannot pool across separators ("Years - King - Years"). When artist
        // metadata is present, require exact full-artist identity or distinct-segment core credit
        // matching.
        val primaryArtist = extractPrimaryArtistForMatch(tArtist).ifBlank { tArtist }
        val targetArtistId = normalizeArtistIdentity(tArtist)
        val coreTarget = extractCoreArtist(tArtist)
        val coreTargetSegs = splitArtistSegments(normalizeArtistIdentity(coreTarget), false, true)
        val effectiveCandArtist = if (cArtist.isEmpty()) {
            val inferred = inferArtistFromTitle(cTitle, targetArtistId, coreTargetSegs)
            if ((targetArtistId.isNotEmpty() || coreTargetSegs.isNotEmpty()) && inferred.isEmpty()) {
                return false
            }
            inferred
        } else {
            if (targetArtistId.isNotEmpty() || coreTargetSegs.isNotEmpty()) {
                val rawHaystack = stripChannelTopicSuffix(cArtist)
                val artistHaystack = rawHaystack.lowercase(Locale.ROOT)
                val candArtistId = normalizeArtistIdentity(rawHaystack)
                val exactFullArtist = targetArtistId.isNotEmpty() && (
                    candArtistId == targetArtistId ||
                        stripTrailingChannelSuffixes(candArtistId, targetArtistId) == targetArtistId
                    )
                val candSegs = splitArtistSegments(artistHaystack, false, true)
                val allCoreMatch = matchesCoreCredits(candSegs, coreTargetSegs, exactLen = false)
                if (!exactFullArtist && !allCoreMatch) return false
            }
            candArtistLow
        }

        // Strip artist prefix from both titles BEFORE checking variant markers so an artist name
        // containing a marker word (e.g. "Little Mix - Black Magic" or
        // "Little Mix feat. Jason Derulo - Secret Love Song") never masks "(Mix)".
        val strippedTargetTitle = stripArtistFromCandTitle(tTitle, tArtist, primaryArtist, coreTargetSegs)
        val strippedCandTitle = stripArtistFromCandTitle(cTitle, tArtist, primaryArtist, coreTargetSegs)
        val strippedTargetNorm = normalizePhraseSpace(strippedTargetTitle)
        val strippedCandNorm = normalizePhraseSpace(strippedCandTitle)
        val targetArtistNorm = normalizePhraseSpace(targetArtistLow)
        val candArtistNorm = normalizePhraseSpace(effectiveCandArtist)
        for (marker in UNWANTED_VARIANT_MARKERS) {
            val titleUnwanted = countWordPhrase(strippedCandNorm, marker) !=
                countWordPhrase(strippedTargetNorm, marker)
            val artistUnwanted = countWordPhrase(candArtistNorm, marker) !=
                countWordPhrase(targetArtistNorm, marker)
            if (titleUnwanted || artistUnwanted) {
                return false
            }
        }

        // 2. Symmetric title verification against candidate title only.
        // Require any meaningful parenthetical qualifiers remaining after allowlisted edition
        // cleanup (e.g. "(Official Piano Version)", "(Part II)") to match before token comparison.
        if (remainingParenQualifiers(strippedTargetTitle) != remainingParenQualifiers(strippedCandTitle)) {
            return false
        }
        val (targetTitleTokens, targetParts) = titleTokensAndParts(strippedTargetTitle)
        if (targetTitleTokens.isEmpty()) return false
        val (candTitleTokensList, rawCandParts) = titleTokensAndParts(strippedCandTitle)
        val targetTitleSet = targetTitleTokens.toSet()
        val candTitleTokens = candTitleTokensList.toSet()
        if (candTitleTokens.isEmpty()) return false

        if (targetParts != rawCandParts) return false

        val titleHits = targetTitleTokens.count { it in candTitleTokens }
        if (titleHits < targetTitleTokens.size) return false

        // After edition cleanup and artist-prefix removal, reject any extra meaningful
        // title token (e.g. "One More Time - Official Piano Version") so unparenthesized
        // variants never substitute for the requested recording.
        val extraTitleTokens = candTitleTokens.count { it !in targetTitleSet }
        return extraTitleTokens == 0
    }
}
