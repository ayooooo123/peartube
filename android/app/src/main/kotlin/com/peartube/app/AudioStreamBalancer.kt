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
        "version", "topic", "vevo", "records",
    )

    private val TITLE_NOISE_WORDS = setOf(
        "the", "a", "an", "and", "of", "feat", "ft", "featuring", "official", "audio",
        "video", "music", "lyric", "lyrics", "hd", "hq", "4k", "remaster", "remastered",
        "version", "topic", "vevo", "records",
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

    // Single-word variant markers that also occur in legitimate original artist names
    // (e.g. "Little Mix", "Live", "Lil' Flip"). Still enforced on song titles and known
    // artist/guest credits, but skipped only when checking an unspecified primary artist.
    private val AMBIGUOUS_ARTIST_NAME_MARKERS = setOf("mix", "mixed", "live", "flip")

    private val NOISE_PARENS_RE = Regex(
        """[\(\[][^\)\]]*[\)\]]""",
    )
    private val EDITION_ALLOWLIST = setOf(
        "official", "audio", "video", "music", "lyric", "lyrics", "visualizer",
        "remaster", "remastered", "hd", "hq", "4k",
        "version", "digital", "standard", "edition", "deluxe",
        "topic", "vevo",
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
            out.add(tok)
        }
        if (out.isEmpty()) {
            out.addAll(allTokens)
        }
        return out to parts
    }

    private val PRIMARY_ARTIST_DELIMS = listOf(
        ",", ";", "•", "·",
        " feat.", " feat ", " ft.", " ft ", " featuring ",
        " with ", " / ",
    )
    private val COLLAB_EXTRA_DELIMS = listOf(" and ", "&")

    private val FEATURING_DELIMS = listOf(
        " feat.", " feat ", " ft.", " ft ", " featuring ", " with ",
    )

    private val CHANNEL_SUFFIX_WORDS = setOf("topic", "official", "vevo", "music", "records")

    private fun isChannelSuffixTail(raw: String): Boolean {
        val words = raw.trim().lowercase(Locale.ROOT).split(Regex("""\s+""")).filter { it.isNotEmpty() }
        return words.isNotEmpty() && words.all { it in CHANNEL_SUFFIX_WORDS }
    }

    private fun findCollabXSep(raw: String): Int? {
        var offset = 0
        while (offset < raw.length) {
            val idx = raw.indexOf(" x ", offset, ignoreCase = true)
            if (idx < 0) return null
            val after = raw.substring(idx + 3).trimStart()
            if (idx >= 1 &&
                after.firstOrNull()?.isLetterOrDigit() == true &&
                !after.startsWith("and ", ignoreCase = true) &&
                !after.startsWith("x ", ignoreCase = true) &&
                !isChannelSuffixTail(after)
            ) {
                return idx
            }
            offset = idx + 2
        }
        return null
    }

    private fun extractPrimaryArtistForMatch(raw: String): String {
        val (withoutParenFeat, _) = extractFeaturedArtistsFromTitle(raw)
        val trimmed = withoutParenFeat.trim()
        if (trimmed.isEmpty()) return ""
        // Prioritize explicit collaboration/featuring delimiters over standalone " x " so artist
        // names ending in X (e.g. "Lil Nas X feat. Billy Ray Cyrus") never split at " x ".
        // Search the original string case-insensitively so Unicode expansions (e.g. 'İ') never shift offsets.
        val earliest = PRIMARY_ARTIST_DELIMS
            .mapNotNull { sep -> trimmed.indexOf(sep, ignoreCase = true).takeIf { it >= 1 } }
            .minOrNull()
            ?: findCollabXSep(trimmed)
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
        // Split standalone " x " LAST (after "&", " and ", commas, etc.), skipping channel-suffix
        // tails such as "Lil Nas X Official" so artist names ending in X stay intact.
        val afterX = ArrayList<String>()
        for (seg in segs) {
            var rest = seg
            while (true) {
                val idx = findCollabXSep(rest) ?: break
                val left = rest.substring(0, idx).trim()
                if (left.isNotEmpty()) afterX.add(left)
                rest = rest.substring(idx + 3).trim()
            }
            if (rest.isNotEmpty()) afterX.add(rest)
        }
        return afterX
    }

    private fun splitArtistPrimaryAndFeatured(raw: String): Pair<List<String>, List<String>> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList<String>() to emptyList()
        val (withoutParenFeat, parenFeatured) = extractFeaturedArtistsFromTitle(trimmed)
        val head = withoutParenFeat.trim()
        val earliest = FEATURING_DELIMS
            .mapNotNull { sep -> head.indexOf(sep, ignoreCase = true).takeIf { it >= 1 }?.let { it to sep.length } }
            .minByOrNull { it.first }
        return if (earliest != null) {
            val (idx, sepLen) = earliest
            val primary = splitArtistSegments(head.substring(0, idx), false, true)
            val inlineFeatured = splitArtistSegments(head.substring(idx + sepLen), false, true)
            primary to mergeCreditMultisets(inlineFeatured, parenFeatured)
        } else {
            splitArtistSegments(head, false, true) to parenFeatured
        }
    }

    private fun removeOverlappingGuests(primary: List<String>, featured: List<String>): List<String> {
        if (featured.isEmpty()) return primary
        var remainingGuests = ArrayList(featured)
        val out = ArrayList<String>(primary.size)
        for (seg in primary) {
            val idx = remainingGuests.indexOfFirst { g -> creditsEquivalent(seg, g) }
            if (idx >= 0) {
                remainingGuests.removeAt(idx)
                continue
            }
            val parts = splitArtistSegments(seg, false, true)
            if (parts.size > 1) {
                val trial = ArrayList(remainingGuests)
                var allFound = true
                for (part in parts) {
                    val pos = trial.indexOfFirst { g -> creditsEquivalent(part, g) }
                    if (pos >= 0) {
                        trial.removeAt(pos)
                    } else {
                        allFound = false
                        break
                    }
                }
                if (allFound) {
                    remainingGuests = trial
                    continue
                }
            }
            out.add(seg)
        }
        return out
    }

    private fun reconcileLinkedCredits(rawSegs: List<String>, linked: List<String>): List<String> {
        var remaining = ArrayList(rawSegs)
        val order = linked.mapIndexedNotNull { idx, name ->
            val parts = splitArtistSegments(name, false, true)
            if (parts.isEmpty()) null else idx to parts
        }.sortedWith(compareByDescending<Pair<Int, List<String>>> { it.second.size }.thenBy { it.first })

        val matchedByIdx = ArrayList<Pair<Int, String>>()
        for ((idx, parts) in order) {
            val trial = ArrayList(remaining)
            var allFound = true
            for (part in parts) {
                val pos = trial.indexOfFirst { s -> creditsEquivalent(s, part) }
                if (pos >= 0) {
                    trial.removeAt(pos)
                } else {
                    allFound = false
                    break
                }
            }
            if (allFound) {
                remaining = trial
                matchedByIdx.add(idx to linked[idx])
            }
        }
        matchedByIdx.sortBy { it.first }
        val out = ArrayList<String>(matchedByIdx.size + remaining.size)
        for ((_, name) in matchedByIdx) out.add(name)
        out.addAll(remaining)
        return out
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

    private fun splitAtomicTitleSegments(raw: String): List<String> {
        var segs = listOf(raw)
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
        return segs
    }

    private fun inferArtistFromTitle(
        candTitle: String,
        targetArtistId: String,
        coreTargetSegs: List<String>,
    ): String {
        val cleanedTitle = stripNoiseParens(candTitle)
        val atomicSegs = splitAtomicTitleSegments(cleanedTitle)
        if (atomicSegs.size < 2) return ""
        fun segMatches(side: String): Boolean {
            val sideId = normalizeArtistIdentity(side)
            if (targetArtistId.isNotEmpty() && (
                    sideId == targetArtistId ||
                        stripTrailingChannelSuffixes(sideId, targetArtistId) == targetArtistId
                    )
            ) {
                return true
            }
            val (sidePrimary, sideFeatured) = splitArtistPrimaryAndFeatured(sideId)
            val segs = ArrayList<String>(sidePrimary.size + sideFeatured.size).apply {
                addAll(removeOverlappingGuests(sidePrimary, sideFeatured))
                addAll(sideFeatured)
            }
            return matchesCoreCredits(segs, coreTargetSegs, exactLen = false)
        }
        for (seg in atomicSegs) {
            if (segMatches(seg)) return seg
        }
        return ""
    }

    private fun stripArtistFromCandTitle(
        candTitle: String,
        fullArtist: String,
        primaryArtist: String,
        coreTargetSegs: List<String>,
    ): Pair<String, String> {
        val fullArtistId = normalizeArtistIdentity(fullArtist)
        val primaryArtistId = normalizeArtistIdentity(primaryArtist)
        if (fullArtistId.isEmpty() && primaryArtistId.isEmpty() && coreTargetSegs.isEmpty()) {
            return candTitle to ""
        }
        fun matchedArtistRaw(rawSeg: String): String? {
            val segId = normalizeArtistIdentity(rawSeg)
            val cleanedRaw = stripNoiseParens(rawSeg)
            val cleanedSegId = normalizeArtistIdentity(cleanedRaw)
            val strippedSegId = stripTrailingChannelSuffixes(cleanedRaw, fullArtistId)
            val (segPrimary, segFeatured) = splitArtistPrimaryAndFeatured(cleanedSegId)
            val segSegs = ArrayList<String>(segPrimary.size + segFeatured.size).apply {
                addAll(removeOverlappingGuests(segPrimary, segFeatured))
                addAll(segFeatured)
            }
            return if ((fullArtistId.isNotEmpty() && (segId == fullArtistId || cleanedSegId == fullArtistId || strippedSegId == fullArtistId)) ||
                (primaryArtistId.isNotEmpty() && (segId == primaryArtistId || cleanedSegId == primaryArtistId || strippedSegId == primaryArtistId)) ||
                matchesCoreCredits(segSegs, coreTargetSegs, exactLen = true)
            ) {
                cleanedSegId
            } else {
                null
            }
        }
        for (sep in TITLE_SEPARATORS) {
            val idx = candTitle.indexOf(sep)
            if (idx <= 0) continue
            val left = candTitle.substring(0, idx)
            val right = candTitle.substring(idx + sep.length)
            // Preserve punctuation in artist-segment matching so "+44" never strips "44 - ...",
            // and never strip a right-hand suffix that matches an unwanted variant marker
            // (e.g. band "Live" must not strip "- Live" from "Lightning Crashes - Live").
            if (right.trim().isNotEmpty()) {
                val matched = matchedArtistRaw(left)
                if (matched != null) return right.trim() to matched
            }
            val rightNorm = normalizePhraseSpace(right)
            val rightIsVariantMarker = UNWANTED_VARIANT_MARKERS.any { countWordPhrase(rightNorm, it) > 0 }
            if (!rightIsVariantMarker && left.trim().isNotEmpty()) {
                val matched = matchedArtistRaw(right)
                if (matched != null) return left.trim() to matched
            }
        }
        return candTitle to ""
    }

    internal fun stripVerifiedArtistFromTitle(rawTitle: String, rawArtist: String): String =
        stripOwnArtistPrefix(rawTitle.trim(), rawArtist.trim()).first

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

    private val FEAT_PREFIXES = listOf("feat. ", "feat.", "feat ", "ft. ", "ft.", "ft ", "featuring ", "with ")
    private val TRAILING_FEAT_SEPS = listOf(" feat. ", " feat ", " ft. ", " ft ", " featuring ")

    private fun stripFeatPrefix(raw: String): String? {
        val trimmed = raw.trim()
        for (prefix in FEAT_PREFIXES) {
            if (trimmed.startsWith(prefix, ignoreCase = true)) {
                return trimmed.substring(prefix.length).trim()
            }
        }
        return null
    }

    private fun creditsEquivalent(a: String, b: String): Boolean =
        a == b || stripTrailingChannelSuffixes(a, "") == stripTrailingChannelSuffixes(b, "")

    private fun mergeCreditMultisets(base: List<String>, extra: List<String>): List<String> {
        val out = ArrayList<String>(base)
        val extraCounts = ArrayList<Pair<String, Int>>()
        for (seg in extra) {
            if (seg.isEmpty()) continue
            val idx = extraCounts.indexOfFirst { (s, _) -> creditsEquivalent(s, seg) }
            if (idx >= 0) {
                extraCounts[idx] = extraCounts[idx].first to (extraCounts[idx].second + 1)
            } else {
                extraCounts.add(seg to 1)
            }
        }
        for ((seg, needed) in extraCounts) {
            val have = out.count { s -> creditsEquivalent(s, seg) }
            repeat((needed - have).coerceAtLeast(0)) {
                out.add(seg)
            }
        }
        return out
    }

    private fun extractFeaturedArtistsFromTitle(raw: String): Pair<String, List<String>> {
        val afterEdition = stripNoiseParens(raw)
        val out = StringBuilder(afterEdition.length)
        val featured = ArrayList<String>()
        var i = 0
        while (i < afterEdition.length) {
            val open = afterEdition[i]
            if (open == '(' || open == '[') {
                val close = if (open == '(') ')' else ']'
                val endIdx = afterEdition.indexOf(close, i + 1)
                if (endIdx > i) {
                    val inner = afterEdition.substring(i + 1, endIdx)
                    val guest = stripFeatPrefix(inner)
                    if (!guest.isNullOrEmpty() &&
                        !guest.contains(" - ") &&
                        !guest.contains(" – ") &&
                        !guest.contains(" — ")
                    ) {
                        val segs = splitArtistSegments(guest.lowercase(Locale.ROOT), false, true)
                        if (segs.isNotEmpty()) {
                            featured.addAll(segs)
                            out.append(' ')
                            i = endIdx + 1
                            continue
                        }
                    }
                }
            }
            out.append(open)
            i++
        }
        var base = out.toString().trim().replace(Regex("""\s+"""), " ")
        val trailingFeat = TRAILING_FEAT_SEPS
            .mapNotNull { sep -> base.indexOf(sep, ignoreCase = true).takeIf { it > 0 }?.let { it to sep.length } }
            .minByOrNull { it.first }
        if (trailingFeat != null) {
            val (idx, sepLen) = trailingFeat
            val head = base.substring(0, idx).trim()
            val tail = base.substring(idx + sepLen).trim()
            if (head.isNotEmpty() &&
                tail.isNotEmpty() &&
                !tail.contains('(') &&
                !tail.contains('[') &&
                !tail.contains(" - ") &&
                !tail.contains(" – ") &&
                !tail.contains(" — ")
            ) {
                val segs = splitArtistSegments(tail.lowercase(Locale.ROOT), false, true)
                if (segs.isNotEmpty()) {
                    featured.addAll(segs)
                    base = head
                }
            }
        }
        return base to featured
    }

    internal fun normalizePunctTitle(raw: String): String =
        raw.replace('\u2018', '\'')
            .replace('\u2019', '\'')
            .replace('\u201C', '"')
            .replace('\u201D', '"')
            .lowercase(Locale.ROOT)
            .trim()
            .replace(Regex("""\s+"""), " ")

    private fun stripOwnArtistPrefix(title: String, artist: String): Pair<String, String> {
        val trimmedArtist = artist.trim()
        if (trimmedArtist.isEmpty()) return title to ""
        val primaryArtist = extractPrimaryArtistForMatch(trimmedArtist).ifBlank { trimmedArtist }
        val artistId = normalizeArtistIdentity(trimmedArtist)
        val (artistPrimary, artistFeatured) = splitArtistPrimaryAndFeatured(artistId)
        val coreSegs = mergeCreditMultisets(artistPrimary, artistFeatured)
        var (stripped, prefixRaw) =
            stripArtistFromCandTitle(title, trimmedArtist, primaryArtist, coreSegs)
        if (prefixRaw.isEmpty() && artistPrimary.isNotEmpty()) {
            val primaryStrip = stripArtistFromCandTitle(title, trimmedArtist, primaryArtist, artistPrimary)
            stripped = primaryStrip.first
            prefixRaw = primaryStrip.second
        }
        if (prefixRaw.isEmpty() && artistPrimary.isNotEmpty()) {
            fun stripUnambiguousChannel(raw: String): String {
                var s = normalizeArtistIdentity(raw)
                while (true) {
                    var changed = false
                    for (suffix in listOf(" topic", " official", " vevo")) {
                        if (s.endsWith(suffix) && s.length > suffix.length) {
                            val head = s.substring(0, s.length - suffix.length).trimEnd()
                            if (head.isNotEmpty()) {
                                s = head
                                changed = true
                                break
                            }
                        }
                    }
                    if (!changed) break
                }
                return s
            }
            val normPrimary = artistPrimary.map(::stripUnambiguousChannel)
            for (sep in TITLE_SEPARATORS) {
                val idx = title.indexOf(sep)
                if (idx <= 0) continue
                val left = title.substring(0, idx)
                val right = title.substring(idx + sep.length)
                fun checkSide(rawSeg: String): String? {
                    val cleanedRaw = stripNoiseParens(rawSeg)
                    val cleanedSegId = normalizeArtistIdentity(cleanedRaw)
                    val (segP, segF) = splitArtistPrimaryAndFeatured(cleanedSegId)
                    val segAll = ArrayList<String>(segP.size + segF.size).apply {
                        addAll(removeOverlappingGuests(segP, segF))
                        addAll(segF)
                    }
                    return if (segAll.isNotEmpty() && matchesCoreCredits(segAll, normPrimary, exactLen = false)) {
                        cleanedSegId
                    } else {
                        null
                    }
                }
                if (right.trim().isNotEmpty()) {
                    val matched = checkSide(left)
                    if (matched != null) return right.trim() to matched
                }
                val rightNorm = normalizePhraseSpace(right)
                val rightIsVariantMarker = UNWANTED_VARIANT_MARKERS.any { countWordPhrase(rightNorm, it) > 0 }
                if (!rightIsVariantMarker && left.trim().isNotEmpty()) {
                    val matched = checkSide(right)
                    if (matched != null) return left.trim() to matched
                }
            }
        }
        return stripped to prefixRaw
    }

    internal fun canonicalRecordingKey(rawArtist: String, rawTitle: String): Pair<String, String>? {
        val tArtist = rawArtist.trim()
        val tTitle = rawTitle.trim()
        if (tArtist.isEmpty() || tTitle.isEmpty()) return null
        val targetArtistId = normalizeArtistIdentity(tArtist)
        val (strippedTitle, strippedPrefixRaw) = stripOwnArtistPrefix(tTitle, tArtist)
        val (cleanTitle, titleFeatured) = extractFeaturedArtistsFromTitle(strippedTitle)
        val (artistPrimary, artistFeatured) = splitArtistPrimaryAndFeatured(targetArtistId)
        val (prefixPrimary, prefixFeatured) = splitArtistPrimaryAndFeatured(strippedPrefixRaw)
        val featured = mergeCreditMultisets(
            mergeCreditMultisets(artistFeatured, prefixFeatured),
            titleFeatured,
        )
        val primaryRaw = if (prefixPrimary.isNotEmpty()) {
            mergeCreditMultisets(prefixPrimary, artistPrimary)
        } else {
            artistPrimary
        }
        val primary = removeOverlappingGuests(primaryRaw, featured)
        val normTitle = normalizePunctTitle(stripNoiseParens(cleanTitle))
            .ifEmpty { normalizePunctTitle(cleanTitle) }
        if (normTitle.isEmpty()) return null
        val artistKey = when {
            primary.isNotEmpty() -> {
                val lead = primary.first()
                val coPrimary = primary.drop(1).sorted()
                val pPart = (listOf(lead) + coPrimary).joinToString(",") { "${it.length}:$it" }
                val fPart = featured.sorted().joinToString(",") { "${it.length}:$it" }
                if (featured.isEmpty()) "p:$pPart" else "p:$pPart;f:$fPart"
            }
            featured.isNotEmpty() -> {
                "f:" + featured.sorted().joinToString(",") { "${it.length}:$it" }
            }
            else -> return null
        }
        return artistKey to normTitle
    }

    internal fun durationMatches(candDurationSec: Int, expectedDurationSec: Int): Boolean {
        if (candDurationSec <= 0 || expectedDurationSec <= 0) return true
        val minDur = maxOf(Math.round(expectedDurationSec * 0.65).toInt(), 1)
        val maxDur = maxOf(Math.round(expectedDurationSec * 1.45).toInt(), expectedDurationSec + 5)
        return candDurationSec in minDur..maxDur
    }

    internal fun strictPunctuationMismatchDurationMatches(
        candDurationSec: Int,
        expectedDurationSec: Int,
    ): Boolean {
        if (candDurationSec <= 0 || expectedDurationSec <= 0) return true
        val maxDiff = Math.round(expectedDurationSec * 0.12).toInt().coerceIn(3, 15)
        return kotlin.math.abs(candDurationSec - expectedDurationSec) <= maxDiff
    }

    internal fun resolvedDurationMatches(
        resolvedDurSec: Int,
        expectedDurationSec: Int,
        exactPunctTitle: Boolean = true,
    ): Boolean =
        durationMatches(resolvedDurSec, expectedDurationSec) &&
            (exactPunctTitle || strictPunctuationMismatchDurationMatches(resolvedDurSec, expectedDurationSec))

    /**
     * Evaluates whether a candidate strongly matches the target track, returning whether the
     * cleaned title also matched punctuation-for-punctuation (`true` / `false`), or `null` on mismatch.
     */
    internal fun evaluateMatch(
        targetArtist: String,
        targetTitle: String,
        candArtist: String,
        candTitle: String,
        candDurationSec: Int = 0,
        expectedDurationSec: Int = 0,
        candLinkedArtists: List<String> = emptyList(),
    ): Boolean? {
        val tTitle = targetTitle.trim()
        val tArtist = targetArtist.trim()
        val cTitle = candTitle.trim()
        val cArtist = candArtist.trim()
        if (cTitle.isEmpty()) return null

        if (!durationMatches(candDurationSec, expectedDurationSec)) return null

        // 1. Normalize artist credits and extract featured artists from both artist & title fields.
        // Parse target and non-empty candidate prefixes independently via stripOwnArtistPrefix
        // so credit reconciliation is strictly symmetric regardless of input direction.
        val primaryArtist = extractPrimaryArtistForMatch(tArtist).ifBlank { tArtist }
        val targetArtistId = normalizeArtistIdentity(tArtist)
        val (targetArtistPrimary, targetArtistFeatured) = splitArtistPrimaryAndFeatured(targetArtistId)
        val coreTargetSegs = mergeCreditMultisets(targetArtistPrimary, targetArtistFeatured)

        val (strippedTargetTitle, strippedTargetPrefixRaw) = stripOwnArtistPrefix(tTitle, tArtist)
        val (cleanTargetTitle, targetTitleFeatured) = extractFeaturedArtistsFromTitle(strippedTargetTitle)
        val (tPrefixPrimary, tPrefixFeatured) = splitArtistPrimaryAndFeatured(strippedTargetPrefixRaw)
        val targetFeatured = mergeCreditMultisets(
            mergeCreditMultisets(targetArtistFeatured, tPrefixFeatured),
            targetTitleFeatured,
        )
        val targetPrimaryRaw = if (tPrefixPrimary.isNotEmpty()) {
            mergeCreditMultisets(tPrefixPrimary, targetArtistPrimary)
        } else {
            targetArtistPrimary
        }
        val targetPrimary = removeOverlappingGuests(targetPrimaryRaw, targetFeatured)
        val targetAllSegs = ArrayList<String>(targetPrimary.size + targetFeatured.size).apply {
            addAll(targetPrimary)
            addAll(targetFeatured)
        }

        val effectivePrimaryNorm = normalizeArtistIdentity(primaryArtist)
        val effectivePrimaryIsFeatured = effectivePrimaryNorm.isNotEmpty() &&
            splitArtistSegments(effectivePrimaryNorm, false, true)
                .all { seg -> targetFeatured.any { g -> creditsEquivalent(seg, g) } }
        val reconciledPrimary = when {
            targetPrimary.isEmpty() -> ""
            targetPrimary.size == 1 || effectivePrimaryIsFeatured -> targetPrimary[0]
            else -> primaryArtist
        }

        var (strippedCandTitle, strippedCandPrefixRaw) = if (cArtist.isNotEmpty()) {
            stripOwnArtistPrefix(cTitle, cArtist)
        } else {
            cTitle to ""
        }
        if (cArtist.isNotEmpty() && strippedCandPrefixRaw.isEmpty()) {
            val firstLinked = candLinkedArtists.firstOrNull()?.trim().orEmpty()
            if (firstLinked.isNotEmpty()) {
                val linkedStrip = stripOwnArtistPrefix(cTitle, firstLinked)
                strippedCandTitle = linkedStrip.first
                strippedCandPrefixRaw = linkedStrip.second
            }
        }
        if (cArtist.isEmpty() && strippedCandPrefixRaw.isEmpty()) {
            val baseStrip = stripArtistFromCandTitle(cTitle, tArtist, reconciledPrimary, coreTargetSegs)
            strippedCandTitle = baseStrip.first
            strippedCandPrefixRaw = baseStrip.second
            if (strippedCandPrefixRaw.isEmpty() && targetPrimary.isNotEmpty()) {
                val primaryStrip = stripArtistFromCandTitle(cTitle, tArtist, reconciledPrimary, targetPrimary)
                strippedCandTitle = primaryStrip.first
                strippedCandPrefixRaw = primaryStrip.second
            }
            if (strippedCandPrefixRaw.isEmpty() && targetAllSegs.size > coreTargetSegs.size) {
                val combinedStrip = stripArtistFromCandTitle(cTitle, tArtist, reconciledPrimary, targetAllSegs)
                strippedCandTitle = combinedStrip.first
                strippedCandPrefixRaw = combinedStrip.second
            }
        }
        val (cleanCandTitle, candTitleFeatured) = extractFeaturedArtistsFromTitle(strippedCandTitle)
        val (prefixPrimary, prefixFeatured) = splitArtistPrimaryAndFeatured(strippedCandPrefixRaw)

        val featuredOnlyTarget = targetPrimary.isEmpty() && targetFeatured.isNotEmpty()
        fun rolesCompatible(
            candPrimaryRaw: List<String>,
            candFeatured: List<String>,
            combined: List<String>,
        ): Boolean {
            val candPrimary = removeOverlappingGuests(candPrimaryRaw, candFeatured)
            if (featuredOnlyTarget) {
                return if (candFeatured.isNotEmpty()) {
                    candPrimary.size == 1 &&
                        matchesCoreCredits(candFeatured, targetFeatured, exactLen = true)
                } else {
                    if (combined.size < 2) return false
                    val lead = combined[0]
                    val rest = combined.drop(1)
                    val leadSegs = splitArtistSegments(lead, false, true)
                    val leadOverlapsGuest = targetAllSegs.any { g -> creditsEquivalent(lead, g) } ||
                        (leadSegs.isNotEmpty() && leadSegs.all { s -> targetAllSegs.any { g -> creditsEquivalent(s, g) } })
                    if (leadOverlapsGuest) return false
                    if (matchesCoreCredits(rest, targetAllSegs, exactLen = true)) return true
                    val expandedRest = rest.flatMap { seg -> splitArtistSegments(seg, false, true) }
                    matchesCoreCredits(expandedRest, targetAllSegs, exactLen = true)
                }
            }
            if (candFeatured.isNotEmpty()) {
                if (targetFeatured.isNotEmpty()) {
                    if (!matchesCoreCredits(candPrimary, targetPrimary, exactLen = true) ||
                        !matchesCoreCredits(candFeatured, targetFeatured, exactLen = true)
                    ) {
                        return false
                    }
                } else if (targetPrimary.isNotEmpty()) {
                    val lead = targetPrimary[0]
                    val candLead = candPrimary.firstOrNull() ?: return false
                    if (stripTrailingChannelSuffixes(candLead, lead) != lead) return false
                }
            } else if (targetFeatured.isNotEmpty() && targetPrimary.isNotEmpty()) {
                val lead = targetPrimary[0]
                val candLead = candPrimary.firstOrNull() ?: return false
                if (stripTrailingChannelSuffixes(candLead, lead) != lead) return false
            }
            return matchesCoreCredits(combined, targetAllSegs, exactLen = true)
        }

        val (candAllSegs, candPrimaryForMarkers, candFeaturedForMarkers) = if (cArtist.isEmpty()) {
            var inferred = strippedCandPrefixRaw.ifEmpty {
                inferArtistFromTitle(cTitle, targetArtistId, targetAllSegs)
            }
            if (inferred.isEmpty() && candTitleFeatured.isNotEmpty()) {
                val primaryId = normalizeArtistIdentity(reconciledPrimary)
                val primarySegs = targetPrimary.ifEmpty { splitArtistSegments(primaryId, false, true) }
                inferred = inferArtistFromTitle(cTitle, primaryId, primarySegs)
            }
            if ((targetArtistId.isNotEmpty() || targetAllSegs.isNotEmpty()) && inferred.isEmpty()) {
                return null
            }
            val inferredNorm = normalizeArtistIdentity(inferred)
            val (inferredPrimary, inferredFeatured) = splitArtistPrimaryAndFeatured(inferredNorm)
            val candPrimaryRaw = if (prefixPrimary.isNotEmpty()) {
                mergeCreditMultisets(prefixPrimary, inferredPrimary)
            } else {
                inferredPrimary
            }
            val candFeatured = mergeCreditMultisets(
                mergeCreditMultisets(inferredFeatured, prefixFeatured),
                candTitleFeatured,
            )
            val candPrimary = removeOverlappingGuests(candPrimaryRaw, candFeatured)
            val combined = ArrayList<String>(candPrimary.size + candFeatured.size).apply {
                addAll(candPrimary)
                addAll(candFeatured)
            }
            if (targetArtistId.isNotEmpty() || targetAllSegs.isNotEmpty()) {
                val exactInferred = targetArtistId.isNotEmpty() &&
                    targetFeatured.isEmpty() &&
                    strippedTargetPrefixRaw.isEmpty() &&
                    candFeatured.isEmpty() &&
                    strippedCandPrefixRaw.isEmpty() && (
                    inferredNorm == targetArtistId ||
                        stripTrailingChannelSuffixes(inferredNorm, targetArtistId) == targetArtistId
                    )
                val artistOk = exactInferred || rolesCompatible(candPrimaryRaw, candFeatured, combined)
                if (!artistOk) return null
            } else if (candFeatured.isNotEmpty() || combined.size > 1) {
                return null
            }
            Triple(combined, candPrimary, candFeatured)
        } else {
            val rawHaystack = stripChannelTopicSuffix(cArtist)
            val candArtistId = normalizeArtistIdentity(rawHaystack)
            val (artistPrimary, artistFeatured) = splitArtistPrimaryAndFeatured(candArtistId)
            val preserveLinkedBoundaries = targetPrimary.isEmpty() &&
                candLinkedArtists.isNotEmpty() &&
                artistFeatured.isEmpty() &&
                candLinkedArtists.all { a ->
                    val norm = normalizeArtistIdentity(a)
                    norm.isNotEmpty() && splitArtistPrimaryAndFeatured(norm).second.isEmpty()
                }
            val effectiveArtistPrimary = if (preserveLinkedBoundaries) {
                candLinkedArtists.map { normalizeArtistIdentity(it) }
            } else {
                artistPrimary
            }
            val effectivePrefixPrimary = if (preserveLinkedBoundaries && prefixPrimary.isNotEmpty()) {
                if (prefixFeatured.isEmpty() && (
                    strippedCandPrefixRaw == candArtistId ||
                        stripTrailingChannelSuffixes(strippedCandPrefixRaw, candArtistId) == candArtistId
                    )
                ) {
                    effectiveArtistPrimary
                } else {
                    reconcileLinkedCredits(prefixPrimary, effectiveArtistPrimary)
                }
            } else {
                prefixPrimary
            }
            val candPrimaryRaw = if (effectivePrefixPrimary.isNotEmpty()) {
                mergeCreditMultisets(effectivePrefixPrimary, effectiveArtistPrimary)
            } else {
                effectiveArtistPrimary
            }
            val candFeatured = mergeCreditMultisets(
                mergeCreditMultisets(artistFeatured, prefixFeatured),
                candTitleFeatured,
            )
            val candPrimary = removeOverlappingGuests(candPrimaryRaw, candFeatured)
            val combined = ArrayList<String>(candPrimary.size + candFeatured.size).apply {
                addAll(candPrimary)
                addAll(candFeatured)
            }
            if (targetArtistId.isNotEmpty() || targetAllSegs.isNotEmpty()) {
                val exactFullArtist = targetArtistId.isNotEmpty() &&
                    targetFeatured.isEmpty() &&
                    strippedTargetPrefixRaw.isEmpty() &&
                    candFeatured.isEmpty() &&
                    strippedCandPrefixRaw.isEmpty() && (
                    candArtistId == targetArtistId ||
                        stripTrailingChannelSuffixes(candArtistId, targetArtistId) == targetArtistId
                    )
                val artistOk = exactFullArtist || rolesCompatible(candPrimaryRaw, candFeatured, combined)
                if (!artistOk) return null
            } else if (candFeatured.isNotEmpty() || combined.size > 1) {
                return null
            }
            Triple(combined, candPrimary, candFeatured)
        }

        // Check recording-variant markers on the pure song titles (after removing artist prefixes
        // and verified featured-artist credits) and on artist credit lists. When the request omits
        // a primary artist, compare reconciled guest credits symmetrically and still reject
        // unambiguous recording-variant primary channels (e.g. "Karaoke Version") while allowing
        // legitimate band names containing ambiguous single words (e.g. "Little Mix", "Live").
        val cleanTargetNorm = normalizePhraseSpace(cleanTargetTitle)
        val cleanCandNorm = normalizePhraseSpace(cleanCandTitle)
        val targetArtistNorm = if (targetPrimary.isEmpty()) {
            normalizePhraseSpace(targetFeatured.joinToString(" "))
        } else {
            normalizePhraseSpace(targetAllSegs.joinToString(" "))
        }
        val (candUnspecifiedPrimaryNorm, candArtistNorm) = if (targetPrimary.isEmpty()) {
            when {
                candFeaturedForMarkers.isNotEmpty() ->
                    normalizePhraseSpace(candPrimaryForMarkers.joinToString(" ")) to
                        normalizePhraseSpace(candFeaturedForMarkers.joinToString(" "))
                targetFeatured.isNotEmpty() && candAllSegs.size > 1 ->
                    normalizePhraseSpace(candAllSegs.take(1).joinToString(" ")) to
                        normalizePhraseSpace(candAllSegs.drop(1).joinToString(" "))
                else ->
                    normalizePhraseSpace(candAllSegs.joinToString(" ")) to ""
            }
        } else {
            "" to normalizePhraseSpace(candAllSegs.joinToString(" "))
        }
        for (marker in UNWANTED_VARIANT_MARKERS) {
            val titleUnwanted = countWordPhrase(cleanCandNorm, marker) !=
                countWordPhrase(cleanTargetNorm, marker)
            val artistUnwanted = countWordPhrase(candArtistNorm, marker) !=
                countWordPhrase(targetArtistNorm, marker)
            val unspecifiedPrimaryUnwanted = candUnspecifiedPrimaryNorm.isNotEmpty() &&
                marker !in AMBIGUOUS_ARTIST_NAME_MARKERS &&
                countWordPhrase(candUnspecifiedPrimaryNorm, marker) > 0
            if (titleUnwanted || artistUnwanted || unspecifiedPrimaryUnwanted) {
                return null
            }
        }

        // 2. Symmetric title verification against candidate title only (after featured-credit sync).
        if (remainingParenQualifiers(cleanTargetTitle) != remainingParenQualifiers(cleanCandTitle)) {
            return null
        }
        val targetPunctTitle = normalizePunctTitle(cleanTargetTitle)
        val candPunctTitle = normalizePunctTitle(cleanCandTitle)
        // Detect symbol/punctuation-only titles BEFORE musical-key expansion ("#" -> "sharp")
        // so "#" never matches "Sharp", while exact symbol titles ("?", "❤️", "#") match verbatim.
        val targetHasAlnum = cleanTargetTitle.any { it.isLetterOrDigit() }
        val candHasAlnum = cleanCandTitle.any { it.isLetterOrDigit() }
        if (!targetHasAlnum || !candHasAlnum) {
            return if (!targetHasAlnum &&
                !candHasAlnum &&
                targetPunctTitle.isNotEmpty() &&
                targetPunctTitle == candPunctTitle
            ) {
                true
            } else {
                null
            }
        }
        val (targetTitleTokens, targetParts) = titleTokensAndParts(cleanTargetTitle)
        val (candTitleTokens, rawCandParts) = titleTokensAndParts(cleanCandTitle)
        if (targetTitleTokens.isEmpty() || candTitleTokens.isEmpty()) return null
        if (targetParts != rawCandParts) return null

        if (targetTitleTokens != candTitleTokens) return null

        // Reject punctuation-mismatched candidates with materially different durations
        // (e.g. Pink Floyd "In the Flesh?" 196s vs "In the Flesh" 255s).
        val exactPunctTitle = candPunctTitle == targetPunctTitle
        if (!exactPunctTitle &&
            !strictPunctuationMismatchDurationMatches(candDurationSec, expectedDurationSec)
        ) {
            return null
        }
        return exactPunctTitle
    }

    fun isStrongMatch(
        targetArtist: String,
        targetTitle: String,
        candArtist: String,
        candTitle: String,
        candDurationSec: Int = 0,
        expectedDurationSec: Int = 0,
    ): Boolean = evaluateMatch(
        targetArtist = targetArtist,
        targetTitle = targetTitle,
        candArtist = candArtist,
        candTitle = candTitle,
        candDurationSec = candDurationSec,
        expectedDurationSec = expectedDurationSec,
    ) != null
}
