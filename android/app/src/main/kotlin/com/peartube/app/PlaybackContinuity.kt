package com.peartube.app

import com.peartube.app.player.Chapter
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import java.util.Locale

const val NOTICE_BANNER_AUTO_DISMISS_MS = 4_500L
const val ERROR_BANNER_AUTO_DISMISS_MS = 6_500L
const val MAX_WATCHED_DISCOVER_URLS = 64

/**
 * Atomically clears [state] when [expected] is null (explicit user dismiss) or matches the
 * currently displayed notice (auto-dismiss timer), preventing a stale timer from clearing
 * a newer consecutive notice.
 */
internal fun dismissNoticeState(
    state: MutableStateFlow<String?>,
    expected: String? = null,
): Boolean {
    while (true) {
        val current = state.value ?: return false
        if (expected != null && current != expected) return false
        if (state.compareAndSet(current, null)) return true
    }
}

enum class SkipPromptKind {
    Intro,
    Recap,
    CreditsNextEpisode,
    UpNextVideo,
}

data class SkipPrompt(
    val kind: SkipPromptKind,
    val label: String,
    val targetMs: Long? = null,
    val actionIsNext: Boolean = false,
    val key: String,
    val subtitle: String = "",
)

data class MediaSegmentSpan(
    val startMs: Long,
    val endMs: Long,
) {
    val isValid: Boolean get() = startMs >= 0L && endMs > startMs
}

data class MediaSegments(
    val imdbId: String = "",
    val season: Int? = null,
    val episode: Int? = null,
    val isMovie: Boolean = false,
    val source: String = "none",
    val intro: MediaSegmentSpan? = null,
    val recap: MediaSegmentSpan? = null,
    val outro: MediaSegmentSpan? = null,
    val postCredits: MediaSegmentSpan? = null,
    val noIntro: Boolean = false,
    val noRecap: Boolean = false,
    val noOutro: Boolean = false,
) {
    val hasAnySegmentOrFlag: Boolean
        get() = intro?.isValid == true ||
            recap?.isValid == true ||
            outro?.isValid == true ||
            postCredits?.isValid == true ||
            noIntro ||
            noRecap ||
            noOutro

    companion object {
        private const val MAX_SEGMENT_MS = 24L * 60L * 60L * 1_000L

        private fun parseSpan(obj: JSONObject?): MediaSegmentSpan? {
            if (obj == null) return null
            val start = when {
                obj.has("startMs") && !obj.isNull("startMs") -> obj.optLong("startMs", -1L)
                obj.has("start_ms") && !obj.isNull("start_ms") -> obj.optLong("start_ms", -1L)
                else -> -1L
            }
            val end = when {
                obj.has("endMs") && !obj.isNull("endMs") -> obj.optLong("endMs", -1L)
                obj.has("end_ms") && !obj.isNull("end_ms") -> obj.optLong("end_ms", -1L)
                else -> -1L
            }
            return if (start >= 0L && end > start && end <= MAX_SEGMENT_MS) {
                MediaSegmentSpan(startMs = start, endMs = end)
            } else {
                null
            }
        }

        fun fromJson(json: JSONObject): MediaSegments = MediaSegments(
            imdbId = json.optString("imdbId", "").trim().lowercase(Locale.ROOT),
            season = if (json.has("season") && !json.isNull("season")) {
                json.optInt("season", -1).takeIf { it > 0 }
            } else {
                null
            },
            episode = if (json.has("episode") && !json.isNull("episode")) {
                json.optInt("episode", -1).takeIf { it > 0 }
            } else {
                null
            },
            isMovie = json.optBoolean("isMovie", false),
            source = json.optString("source", "none").trim().lowercase(Locale.ROOT).ifBlank { "none" },
            intro = parseSpan(json.optJSONObject("intro")),
            recap = parseSpan(json.optJSONObject("recap")),
            outro = parseSpan(json.optJSONObject("outro")),
            postCredits = parseSpan(json.optJSONObject("postCredits") ?: json.optJSONObject("post_credits")),
            noIntro = json.optBoolean("noIntro", json.optBoolean("no_intro", false)),
            noRecap = json.optBoolean("noRecap", json.optBoolean("no_recap", false)),
            noOutro = json.optBoolean("noOutro", json.optBoolean("no_outro", false)),
        )
    }
}

private val RECAP_CHAPTER_REGEX = Regex(
    """\b(recap|previously\s+on)\b""",
    RegexOption.IGNORE_CASE,
)

private val INTRO_CHAPTER_REGEX = Regex(
    """\b(intro|opening(?:\s+(?:credits|theme|sequence|titles?))?|theme\s+song|title\s+sequence|main\s+titles?|titles|show\s+open)\b|^\s*op(?:\s*\d+)?\s*$""",
    RegexOption.IGNORE_CASE,
)

private val CREDITS_CHAPTER_REGEX = Regex(
    """\b(credits|end\s+credits|closing\s+credits|outro|ending|closing|epilogue|next\s+episode|preview)\b|^\s*ed(?:\s*\d+)?\s*$""",
    RegexOption.IGNORE_CASE,
)


/** The chapter tag (Intro, Recap, Credits) from the same classifiers as the skip prompts, or null. */
fun chapterTag(title: String): String? = when {
    INTRO_CHAPTER_REGEX.containsMatchIn(title) -> "Intro"
    RECAP_CHAPTER_REGEX.containsMatchIn(title) -> "Recap"
    CREDITS_CHAPTER_REGEX.containsMatchIn(title) -> "Credits"
    else -> null
}
/**
 * Merges container chapters and external discover chapters into a single sorted list. Prefers
 * [containerChapters] when non-empty. The bounds rule is the same on every surface: drop negative and
 * duplicate starts and starts at or past the end; keep a stored end clamped to the next start and the
 * duration; else end at the next start, else the duration; a last chapter with neither stays open
 * (`endMs` null) until the duration is known; zero-length spans go.
 */
fun normalizePlaybackChapters(
    containerChapters: List<Chapter>,
    discoverChapters: List<VideoChapter>,
    durationMs: Long?,
): List<Chapter> {
    val safeDuration = durationMs?.takeIf { it > 0L }
    val raw: List<Chapter> = if (containerChapters.isNotEmpty()) {
        containerChapters.mapIndexed { idx, ch ->
            Chapter(
                title = ch.title.trim().ifBlank { "Chapter ${idx + 1}" },
                startMs = ch.startMs,
                endMs = ch.endMs?.takeIf { it > ch.startMs },
            )
        }
    } else {
        discoverChapters.mapIndexed { idx, ch ->
            Chapter(
                title = ch.title.trim().ifBlank { "Chapter ${idx + 1}" },
                startMs = ch.startSec * 1_000L,
                endMs = ch.endSec?.takeIf { it > ch.startSec }?.times(1_000L),
            )
        }
    }
    val sorted = raw
        .filter { it.startMs >= 0L && (safeDuration == null || it.startMs < safeDuration) }
        .sortedBy { it.startMs }
        .distinctBy { it.startMs }
    return sorted.mapIndexedNotNull { idx, ch ->
        val limit = listOfNotNull(sorted.getOrNull(idx + 1)?.startMs, safeDuration).minOrNull()
        val end = ch.endMs?.let { stored -> limit?.let { minOf(stored, it) } ?: stored } ?: limit
        if (end != null && end <= ch.startMs) null else ch.copy(endMs = end)
    }
}

/**
 * Detects an active Skip Intro or Skip Recap prompt.
 * Precedence: verified IntroDB [segments] -> container chapters -> conservative episode-start fallback.
 * Respects [MediaSegments.noIntro] / [MediaSegments.noRecap] and keeps recap chapters independent of intro detection.
 */
fun detectSkipIntroPrompt(
    positionMs: Long,
    durationMs: Long?,
    chapters: List<Chapter>,
    isEpisode: Boolean,
    segments: MediaSegments? = null,
): SkipPrompt? {
    if (positionMs < 0L) return null
    val safeDuration = durationMs?.takeIf { it > 0L }

    // 1. Verified IntroDB / P2P segments take priority over chapter heuristics and timer fallbacks.
    val segRecap = segments?.recap?.takeIf { it.isValid && !segments.noRecap }
    val segIntro = segments?.intro?.takeIf { it.isValid && !segments.noIntro }
    val hasSegmentRecap = segRecap != null || segments?.noRecap == true
    val hasSegmentIntro = segIntro != null || segments?.noIntro == true

    if (segRecap != null) {
        val endMs = safeDuration?.let { it.coerceAtMost(segRecap.endMs) } ?: segRecap.endMs
        val activeEndMs = endMs - 1_500L
        if (activeEndMs > segRecap.startMs && positionMs in segRecap.startMs until activeEndMs) {
            return SkipPrompt(
                kind = SkipPromptKind.Recap,
                label = "Skip Recap",
                targetMs = endMs,
                actionIsNext = false,
                key = "segment:recap:${segRecap.startMs}:$endMs",
            )
        }
    }
    if (segIntro != null) {
        val endMs = safeDuration?.let { it.coerceAtMost(segIntro.endMs) } ?: segIntro.endMs
        val activeEndMs = endMs - 1_500L
        if (activeEndMs > segIntro.startMs && positionMs in segIntro.startMs until activeEndMs) {
            return SkipPrompt(
                kind = SkipPromptKind.Intro,
                label = "Skip Intro",
                targetMs = endMs,
                actionIsNext = false,
                key = "segment:intro:${segIntro.startMs}:$endMs",
            )
        }
    }

    // 2. Container chapters (Recap tracking is strictly separate from Intro tracking).
    val maxStartMs = minOf(600_000L, ((safeDuration ?: 3_600_000L) * 35L) / 100L)
    var hasMatchingIntroChapter = false
    var hasMatchingRecapChapter = false

    for (idx in chapters.indices) {
        val ch = chapters[idx]
        val title = ch.title.trim()
        if (title.isEmpty()) continue
        val isRecap = RECAP_CHAPTER_REGEX.containsMatchIn(title)
        val isIntro = !isRecap && INTRO_CHAPTER_REGEX.containsMatchIn(title)
        if (!isRecap && !isIntro) continue
        if (isRecap && hasSegmentRecap) continue
        if (isIntro && hasSegmentIntro) continue

        val endMs = ch.endMs
            ?: chapters.getOrNull(idx + 1)?.startMs?.takeIf { it > ch.startMs }
            ?: safeDuration?.takeIf { it > ch.startMs }
            ?: continue
        val lengthMs = endMs - ch.startMs
        if (ch.startMs !in 0L..maxStartMs) continue
        if (lengthMs !in 4_000L..240_000L) continue

        if (isRecap) {
            hasMatchingRecapChapter = true
        } else {
            hasMatchingIntroChapter = true
        }
        val activeEndMs = endMs - 1_500L
        if (activeEndMs > ch.startMs && positionMs in ch.startMs until activeEndMs) {
            val kind = if (isRecap) SkipPromptKind.Recap else SkipPromptKind.Intro
            val label = if (isRecap) "Skip Recap" else "Skip Intro"
            return SkipPrompt(
                kind = kind,
                label = label,
                targetMs = endMs,
                actionIsNext = false,
                key = "chapter:${kind.name.lowercase(Locale.ROOT)}:${ch.startMs}:$endMs",
            )
        }
    }

    // 3. Conservative episode-start fallback when neither IntroDB nor container chapters identified an intro.
    // Never suppressed by a Recap chapter alone (`hasMatchingRecapChapter` is tracked separately).
    if (!hasSegmentIntro && !hasMatchingIntroChapter && isEpisode && safeDuration != null && safeDuration >= 12L * 60_000L) {
        if (positionMs in 0L until 95_000L) {
            val targetMs = (positionMs + 85_000L).coerceAtMost(safeDuration - 30_000L)
            if (targetMs > positionMs + 5_000L) {
                return SkipPrompt(
                    kind = SkipPromptKind.Intro,
                    label = "Skip Intro",
                    targetMs = targetMs,
                    actionIsNext = false,
                    key = "fallback:intro",
                )
            }
        }
    }

    return null
}

/**
 * Detects an active Skip Credits / Next Episode / Up Next prompt when a next queued item exists.
 * Precedence: verified IntroDB [segments] (`outro` / `noOutro`) -> container credits chapters -> widened fallback window.
 * Returns null when [hasNext] is false so standalone movies and final episodes stay uninterrupted.
 */
fun detectSkipCreditsOrNextPrompt(
    positionMs: Long,
    durationMs: Long?,
    chapters: List<Chapter>,
    isEpisode: Boolean,
    isExternalVideo: Boolean,
    hasNext: Boolean,
    nextTitle: String = "",
    segments: MediaSegments? = null,
): SkipPrompt? {
    if (!hasNext || positionMs < 0L) return null
    val safeDuration = durationMs?.takeIf { it > 0L }
    val minStartMs = ((safeDuration ?: 0L) * 65L) / 100L
    val cleanNextTitle = nextTitle.trim()

    // 0. Suppress credits/Up Next card inside a known post-credits scene (even when outro overlaps
    // or only postCredits is present alongside a credits chapter). Separate EOF countdown handles hard EOF.
    val segPostCredits = segments?.postCredits?.takeIf { it.isValid }
    if (segPostCredits != null) {
        val postEndMs = safeDuration?.let { it.coerceAtMost(segPostCredits.endMs) } ?: segPostCredits.endMs
        if (postEndMs > segPostCredits.startMs && positionMs in segPostCredits.startMs until postEndMs) {
            return null
        }
    }

    // 1. Verified IntroDB / P2P outro segment or confirmed no-outro flag.
    if (!isExternalVideo) {
        val segOutro = segments?.outro?.takeIf { it.isValid && !segments.noOutro }
        if (segOutro != null) {
            if (safeDuration == null || segOutro.startMs < safeDuration) {
                val outroEndMs = safeDuration?.let { it.coerceAtMost(segOutro.endMs) } ?: segOutro.endMs
                return if (outroEndMs > segOutro.startMs && positionMs in segOutro.startMs until outroEndMs) {
                    SkipPrompt(
                        kind = SkipPromptKind.CreditsNextEpisode,
                        label = "Skip Credits · Next Episode",
                        targetMs = null,
                        actionIsNext = true,
                        key = "segment:outro:${segOutro.startMs}",
                        subtitle = cleanNextTitle,
                    )
                } else {
                    null
                }
            }
        } else if (segments?.noOutro == true) {
            return null
        }
    }

    var hasMatchingCreditsChapter = false

    for (ch in chapters) {
        val title = ch.title.trim()
        if (title.isEmpty()) continue
        if (!CREDITS_CHAPTER_REGEX.containsMatchIn(title)) continue
        if (ch.startMs < minStartMs) continue
        if (safeDuration == null && ch.startMs <= 0L) continue
        if (safeDuration != null && ch.startMs >= safeDuration) continue

        // Do not let a very late Preview/Tag chapter (last 30s) suppress the end-credits fallback window.
        val isVeryLateChapter = safeDuration != null && ch.startMs > safeDuration - 30_000L
        if (!isVeryLateChapter) {
            hasMatchingCreditsChapter = true
        }
        if (positionMs >= ch.startMs) {
            return if (isExternalVideo) {
                SkipPrompt(
                    kind = SkipPromptKind.UpNextVideo,
                    label = "Up Next",
                    targetMs = null,
                    actionIsNext = true,
                    key = "chapter:up-next:${ch.startMs}",
                    subtitle = cleanNextTitle,
                )
            } else {
                SkipPrompt(
                    kind = SkipPromptKind.CreditsNextEpisode,
                    label = "Skip Credits · Next Episode",
                    targetMs = null,
                    actionIsNext = true,
                    key = "chapter:credits:${ch.startMs}",
                    subtitle = cleanNextTitle,
                )
            }
        }
    }

    if (hasMatchingCreditsChapter || safeDuration == null) return null

    val remainingMs = safeDuration - positionMs
    if (remainingMs <= 0L) return null

    if (isEpisode) {
        val longEpWindowMs = maxOf(180_000L, ((safeDuration * 10L) / 100L).coerceAtMost(240_000L))
        val longEpActive = safeDuration >= 20L * 60_000L && remainingMs <= longEpWindowMs && positionMs >= 60_000L
        val medEpActive = safeDuration in (15L * 60_000L) until (20L * 60_000L) && remainingMs <= 90_000L && positionMs >= 60_000L
        val shortEpActive = safeDuration in (4L * 60_000L) until (15L * 60_000L) && remainingMs <= 30_000L && positionMs >= 30_000L
        if (longEpActive || medEpActive || shortEpActive) {
            return SkipPrompt(
                kind = SkipPromptKind.CreditsNextEpisode,
                label = "Next Episode",
                targetMs = null,
                actionIsNext = true,
                key = "fallback:next-episode",
                subtitle = cleanNextTitle,
            )
        }
    }

    if (isExternalVideo && safeDuration >= 30_000L && remainingMs <= 12_000L && positionMs >= 10_000L) {
        return SkipPrompt(
            kind = SkipPromptKind.UpNextVideo,
            label = "Up Next",
            targetMs = null,
            actionIsNext = true,
            key = "fallback:up-next",
            subtitle = cleanNextTitle,
        )
    }

    return null
}

fun normalizeDiscoverUrlKey(url: String): String =
    url.trim().lowercase(Locale.ROOT).trimEnd('/')

fun recordWatchedDiscoverUrl(
    watched: LinkedHashSet<String>,
    url: String,
    maxSize: Int = MAX_WATCHED_DISCOVER_URLS,
) {
    val norm = normalizeDiscoverUrlKey(url)
    if (norm.isEmpty()) return
    watched.remove(norm)
    watched.add(norm)
    val cap = maxSize.coerceAtLeast(1)
    while (watched.size > cap) {
        val oldest = watched.firstOrNull() ?: break
        watched.remove(oldest)
    }
}

/**
 * Filters related discover video items to exclude live streams, audio-only items,
 * blank URLs, already-watched URLs in the current session, and duplicates so
 * continuous YouTube/Rumble playback never loops.
 */
fun buildRelatedDiscoverQueueItems(
    related: List<DiscoverItem>,
    currentUrl: String = "",
    watchedUrls: Set<String> = emptySet(),
    existingUrls: Set<String> = emptySet(),
    maxItems: Int = 20,
): List<DiscoverItem> {
    if (related.isEmpty() || maxItems <= 0) return emptyList()
    val seen = LinkedHashSet<String>()
    normalizeDiscoverUrlKey(currentUrl).takeIf { it.isNotEmpty() }?.let { seen.add(it) }
    watchedUrls.forEach { raw ->
        normalizeDiscoverUrlKey(raw).takeIf { it.isNotEmpty() }?.let { seen.add(it) }
    }
    existingUrls.forEach { raw ->
        normalizeDiscoverUrlKey(raw).takeIf { it.isNotEmpty() }?.let { seen.add(it) }
    }
    val out = ArrayList<DiscoverItem>()
    for (item in related) {
        if (item.isLive || item.audioOnly) continue
        val urlKey = normalizeDiscoverUrlKey(item.url)
        if (urlKey.isEmpty() || !seen.add(urlKey)) continue
        out.add(item)
        if (out.size >= maxItems) break
    }
    return out
}
