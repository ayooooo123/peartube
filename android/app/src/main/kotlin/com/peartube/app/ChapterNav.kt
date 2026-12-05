package com.peartube.app

import com.peartube.app.player.Chapter

/**
 * Chapter navigation logic shared by the phone player (Now card, filmstrip, See all sheet) and the TV
 * player (chapter rail, chapter-snap scrub). Chapters come from [normalizePlaybackChapters]: sorted,
 * with `endMs` filled except perhaps on the last one.
 */

/** A seek bar segment as fractions of the whole duration. */
data class ChapterSegment(val from: Float, val to: Float)

/** One storyboard cell: the sheet path, its grid cell, and the pixel crop inside the sheet. */
data class ChapterFrame(
    val url: String,
    val col: Int,
    val row: Int,
    val cols: Int,
    val x: Int,
    val y: Int,
    val width: Int,
    val height: Int,
)

/**
 * Where a chapter tile gets its picture. Storyboard sprites answer today; a relay chapter sheet or a
 * one-frame decode plugs in here later. Null means the tile shows its fallback (number or poster blur).
 */
fun interface ChapterFrameSource {
    fun frameFor(chapter: Chapter, durationMs: Long?): ChapterFrame?
}

class StoryboardFrameSource(private val storyboard: VideoStoryboard?) : ChapterFrameSource {
    override fun frameFor(chapter: Chapter, durationMs: Long?): ChapterFrame? =
        storyboardFrame(storyboard, chapterFrameTimeMs(chapter, durationMs))
}

/** Watched marks allow one second of slack: playback often stops just short of the true end. */
const val CHAPTER_WATCHED_SLACK_MS = 1_000L

fun chapterEndMs(chapter: Chapter, durationMs: Long?): Long =
    chapter.endMs ?: durationMs?.takeIf { it > chapter.startMs } ?: chapter.startMs

fun chapterSegments(chapters: List<Chapter>, durationMs: Long?): List<ChapterSegment> {
    val dur = durationMs?.takeIf { it > 0L } ?: return emptyList()
    if (chapters.size < 2) return emptyList()
    return chapters.map { ch ->
        ChapterSegment(
            from = (ch.startMs.toFloat() / dur).coerceIn(0f, 1f),
            to = (chapterEndMs(ch, dur).toFloat() / dur).coerceIn(0f, 1f),
        )
    }
}

/** Index of the chapter that holds [positionMs], or -1 before the first chapter. */
fun currentChapterIndex(chapters: List<Chapter>, positionMs: Long): Int {
    var idx = -1
    for ((i, ch) in chapters.withIndex()) {
        if (ch.startMs > positionMs) break
        idx = i
    }
    return idx
}

/** Watched means the furthest position ever reached (never the resume point) is at the chapter end. */
fun isChapterWatched(chapter: Chapter, furthestMs: Long, durationMs: Long?): Boolean {
    val end = chapterEndMs(chapter, durationMs)
    return end > chapter.startMs && furthestMs >= end - CHAPTER_WATCHED_SLACK_MS
}

/** A frame a little into the chapter skips the fade at its first second. */
fun chapterFrameTimeMs(chapter: Chapter, durationMs: Long?): Long {
    val len = (chapterEndMs(chapter, durationMs) - chapter.startMs).coerceAtLeast(0L)
    return chapter.startMs + minOf(5_000L, len / 4)
}

fun storyboardFrame(storyboard: VideoStoryboard?, timeMs: Long): ChapterFrame? {
    val sb = storyboard ?: return null
    if (sb.intervalMs <= 0L || sb.count <= 0 || sb.cols <= 0 || sb.rows <= 0) return null
    val per = sb.cols * sb.rows
    val idx = (timeMs.coerceAtLeast(0L) / sb.intervalMs).coerceAtMost((sb.count - 1).toLong()).toInt()
    val sheet = idx / per
    val url = sb.sheets.getOrNull(sheet)?.takeIf { it.isNotBlank() } ?: return null
    val cell = idx % per
    val col = cell % sb.cols
    val row = cell / sb.cols
    return ChapterFrame(url, col, row, sb.cols, col * sb.width, row * sb.height, sb.width, sb.height)
}

/**
 * TV chapter-snap scrub. A short press moves to the next or previous chapter start. A press inside the
 * first [CHAPTER_SNAP_BACK_GRACE_MS] of a chapter goes back one more, like a CD player's previous button.
 */
const val CHAPTER_SNAP_BACK_GRACE_MS = 3_000L

fun chapterSnapTarget(chapters: List<Chapter>, fromMs: Long, forward: Boolean): Long? {
    if (chapters.isEmpty()) return null
    return if (forward) {
        chapters.firstOrNull { it.startMs > fromMs }?.startMs
    } else {
        val idx = currentChapterIndex(chapters, fromMs)
        when {
            idx < 0 -> null
            fromMs - chapters[idx].startMs > CHAPTER_SNAP_BACK_GRACE_MS -> chapters[idx].startMs
            idx > 0 -> chapters[idx - 1].startMs
            else -> chapters[0].startMs.takeIf { it < fromMs }
        }
    }
}
