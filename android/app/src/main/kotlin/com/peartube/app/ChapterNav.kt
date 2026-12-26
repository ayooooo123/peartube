package com.peartube.app

import com.peartube.app.player.Chapter

/**
 * Chapter navigation logic shared by the phone player (Now card, filmstrip, See all sheet) and the TV
 * player (chapter rail, chapter-snap scrub). Chapters come from [normalizePlaybackChapters]: sorted,
 * with `endMs` filled except perhaps on the last one.
 */

/** A seek bar span as fractions of the whole duration; [chapter] is its chapter index, or -1 for uncovered time. */
data class ChapterSegment(val from: Float, val to: Float, val chapter: Int = -1)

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

fun chapterEndMs(chapter: Chapter, durationMs: Long?): Long =
    chapter.endMs ?: durationMs?.takeIf { it > chapter.startMs } ?: chapter.startMs

/**
 * The seek bar split at chapter bounds: each chapter's span, plus a span ([ChapterSegment.chapter] -1) for
 * uncovered time before, between, or after chapters. The spans cover the whole bar, so a cut at each
 * [ChapterSegment.from] after the first marks every bound and no part of the timeline goes undrawn.
 */
fun chapterSegments(chapters: List<Chapter>, durationMs: Long?): List<ChapterSegment> {
    val dur = durationMs?.takeIf { it > 0L } ?: return emptyList()
    if (chapters.size < 2) return emptyList()
    val out = ArrayList<ChapterSegment>(chapters.size + 2)
    var at = 0L
    for ((i, ch) in chapters.withIndex()) {
        if (ch.startMs > at) out += ChapterSegment(at.toFloat() / dur, ch.startMs.toFloat() / dur, -1)
        val end = chapterEndMs(ch, dur).coerceAtMost(dur)
        out += ChapterSegment(ch.startMs.toFloat() / dur, end.toFloat() / dur, i)
        at = end
    }
    if (at < dur) out += ChapterSegment(at.toFloat() / dur, 1f, -1)
    return out
}

/**
 * Index of the chapter that holds [positionMs] (start inclusive, end exclusive), or -1 before the first
 * chapter, in uncovered time between chapters, and after the last. An open last chapter (no end yet) runs
 * on; the last chapter keeps its final instant, so a finished title still shows it.
 */
fun currentChapterIndex(chapters: List<Chapter>, positionMs: Long): Int {
    for ((i, ch) in chapters.withIndex()) {
        val end = ch.endMs ?: Long.MAX_VALUE
        if (positionMs >= ch.startMs && (positionMs < end || (i == chapters.lastIndex && positionMs == end))) return i
    }
    return -1
}

/** The chapter a Now card names: the current one, else the next to start, else the last. -1 only when empty. */
fun shownChapterIndex(chapters: List<Chapter>, positionMs: Long): Int {
    val idx = currentChapterIndex(chapters, positionMs)
    if (idx >= 0 || chapters.isEmpty()) return idx
    val next = chapters.indexOfFirst { it.startMs > positionMs }
    return if (next >= 0) next else chapters.lastIndex
}

/** What a Now card says about the chapter that [shownChapterIndex] picked. */
enum class ChapterNowMode { NOW, UP_NEXT, ENDED }

fun chapterNowMode(chapters: List<Chapter>, positionMs: Long): ChapterNowMode {
    val shown = shownChapterIndex(chapters, positionMs)
    return when {
        shown >= 0 && currentChapterIndex(chapters, positionMs) == shown -> ChapterNowMode.NOW
        shown >= 0 && chapters[shown].startMs > positionMs -> ChapterNowMode.UP_NEXT
        else -> ChapterNowMode.ENDED
    }
}

/**
 * Watched means the furthest position ever reached (never the resume point) is at or past the chapter end.
 * The end is always after the start, so a chapter never entered is never watched.
 */
fun isChapterWatched(chapter: Chapter, furthestMs: Long, durationMs: Long?): Boolean {
    val end = chapterEndMs(chapter, durationMs)
    return end > chapter.startMs && furthestMs >= end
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
        val idx = chapters.indexOfLast { it.startMs <= fromMs }
        when {
            idx < 0 -> null
            fromMs - chapters[idx].startMs > CHAPTER_SNAP_BACK_GRACE_MS -> chapters[idx].startMs
            idx > 0 -> chapters[idx - 1].startMs
            else -> chapters[0].startMs.takeIf { it < fromMs }
        }
    }
}
