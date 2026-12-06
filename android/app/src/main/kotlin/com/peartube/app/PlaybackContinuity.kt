package com.peartube.app

import com.peartube.app.player.Chapter
import kotlinx.coroutines.flow.MutableStateFlow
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

private val RECAP_CHAPTER_REGEX = Regex(
    """\b(recap|previously\s+on)\b""",
    RegexOption.IGNORE_CASE,
)

private val INTRO_CHAPTER_REGEX = Regex(
    """\b(intro|opening(?:\s+(?:credits|theme|sequence))?|theme\s+song|title\s+sequence)\b|^\s*op(?:\s*\d+)?\s*$""",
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
 * Detects an active Skip Intro or Skip Recap prompt from normalized chapters,
 * falling back to a conservative time-based intro prompt for long-form episodes
 * when no intro/recap chapter markers are present.
 */
fun detectSkipIntroPrompt(
    positionMs: Long,
    durationMs: Long?,
    chapters: List<Chapter>,
    isEpisode: Boolean,
): SkipPrompt? {
    if (positionMs < 0L) return null
    val safeDuration = durationMs?.takeIf { it > 0L }
    val maxStartMs = minOf(600_000L, ((safeDuration ?: 3_600_000L) * 35L) / 100L)
    var hasMatchingIntroChapter = false

    for (idx in chapters.indices) {
        val ch = chapters[idx]
        val title = ch.title.trim()
        if (title.isEmpty()) continue
        val isRecap = RECAP_CHAPTER_REGEX.containsMatchIn(title)
        val isIntro = !isRecap && INTRO_CHAPTER_REGEX.containsMatchIn(title)
        if (!isRecap && !isIntro) continue

        val endMs = ch.endMs
            ?: chapters.getOrNull(idx + 1)?.startMs?.takeIf { it > ch.startMs }
            ?: safeDuration?.takeIf { it > ch.startMs }
            ?: continue
        val lengthMs = endMs - ch.startMs
        if (ch.startMs !in 0L..maxStartMs) continue
        if (lengthMs !in 8_000L..240_000L) continue

        hasMatchingIntroChapter = true
        val activeEndMs = endMs - 1_500L
        if (positionMs in ch.startMs until activeEndMs) {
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

    if (!hasMatchingIntroChapter && isEpisode && safeDuration != null && safeDuration >= 12L * 60_000L) {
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
): SkipPrompt? {
    if (!hasNext || positionMs < 0L) return null
    val safeDuration = durationMs?.takeIf { it > 0L }
    val minStartMs = ((safeDuration ?: 0L) * 65L) / 100L
    val cleanNextTitle = nextTitle.trim()
    var hasMatchingCreditsChapter = false

    for (ch in chapters) {
        val title = ch.title.trim()
        if (title.isEmpty()) continue
        if (!CREDITS_CHAPTER_REGEX.containsMatchIn(title)) continue
        if (ch.startMs < minStartMs) continue
        if (safeDuration == null && ch.startMs <= 0L) continue
        if (safeDuration != null && ch.startMs >= safeDuration) continue

        hasMatchingCreditsChapter = true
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
        val longEpActive = safeDuration >= 15L * 60_000L && remainingMs <= 60_000L && positionMs >= 60_000L
        val shortEpActive = safeDuration >= 4L * 60_000L && remainingMs <= 30_000L && positionMs >= 30_000L
        if (longEpActive || shortEpActive) {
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
