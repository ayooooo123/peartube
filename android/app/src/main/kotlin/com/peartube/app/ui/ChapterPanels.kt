package com.peartube.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.ChapterFrame
import com.peartube.app.ChapterFrameSource
import com.peartube.app.chapterEndMs
import com.peartube.app.chapterTag
import com.peartube.app.ChapterNowMode
import com.peartube.app.chapterNowMode
import com.peartube.app.currentChapterIndex
import com.peartube.app.shownChapterIndex
import com.peartube.app.isChapterWatched
import com.peartube.app.player.Chapter
import com.peartube.app.resolveLoopbackThumbUrl
import com.peartube.shared.clock
import java.text.DateFormat
import java.util.Date

/**
 * Design A chapter navigation for the phone player: the Now card, the filmstrip, and the See all sheet.
 * Tiles never wait for a frame: the chapter number on a tint shows until (or unless) a frame loads.
 */
@Composable
internal fun PhoneChapterNav(
    chapters: List<Chapter>,
    positionMs: Long,
    durationMs: Long?,
    furthestMs: Long,
    frameSource: ChapterFrameSource,
    apiUrl: String?,
    onSeek: (Long) -> Unit,
) {
    if (chapters.size < 2) return
    // The Now card names the current chapter, else the next to start, else the last; it never claims a
    // chapter the position is not in. Filmstrip and sheet highlight only a chapter the position is in.
    val idx = shownChapterIndex(chapters, positionMs)
    val live = currentChapterIndex(chapters, positionMs)
    val mode = chapterNowMode(chapters, positionMs)
    var sheetOpen by rememberSaveable { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("CHAPTERS", color = Dim, fontSize = 11.sp, fontWeight = FontWeight.Bold)
        ChapterNowCard(chapters, idx, mode, positionMs, durationMs, frameSource, apiUrl, onSeek)
        ChapterFilmstrip(chapters, idx, live, positionMs, durationMs, furthestMs, frameSource, apiUrl, onSeek) { sheetOpen = true }
    }
    if (sheetOpen) {
        ChapterListSheet(chapters, idx, live, positionMs, durationMs, furthestMs, frameSource, apiUrl, onSeek) { sheetOpen = false }
    }
}

private fun leftLabel(chapter: Chapter, positionMs: Long, durationMs: Long?): String =
    "${clock((chapterEndMs(chapter, durationMs) - positionMs).coerceAtLeast(0L))} left"

private fun chapterProgress(chapter: Chapter, positionMs: Long, durationMs: Long?): Float {
    val len = chapterEndMs(chapter, durationMs) - chapter.startMs
    return if (len <= 0L) 0f else ((positionMs - chapter.startMs).toFloat() / len).coerceIn(0f, 1f)
}

@Composable
private fun ChapterNowCard(
    chapters: List<Chapter>,
    idx: Int,
    mode: ChapterNowMode,
    positionMs: Long,
    durationMs: Long?,
    frameSource: ChapterFrameSource,
    apiUrl: String?,
    onSeek: (Long) -> Unit,
) {
    val cur = chapters[idx]
    val next = chapters.getOrNull(idx + 1)
    val leftMs = (chapterEndMs(cur, durationMs) - positionMs).coerceAtLeast(0L)
    val endsAt = remember(leftMs / 60_000L) {
        DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(System.currentTimeMillis() + leftMs))
    }
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(Color.Black.copy(alpha = 0.36f))
            .border(1.dp, Line, RoundedCornerShape(14.dp))
            .padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ChapterFrameTile(cur, idx, frameSource.frameFor(cur, durationMs), apiUrl, watched = false, Modifier.width(104.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                "${if (mode == ChapterNowMode.NOW) "NOW" else if (mode == ChapterNowMode.UP_NEXT) "UP NEXT" else "ENDED"} · ${idx + 1} of ${chapters.size}",
                color = PearlInk,
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.clip(RoundedCornerShape(50)).background(Pearl).padding(horizontal = 8.dp, vertical = 2.dp),
            )
            ChapterTitle(cur, idx)
            ChapterProgressLine(chapterProgress(cur, positionMs, durationMs))
            Text(
                when (mode) {
                    ChapterNowMode.NOW -> "${clock(leftMs)} left · ends $endsAt"
                    ChapterNowMode.UP_NEXT -> "Starts in ${clock((cur.startMs - positionMs).coerceAtLeast(0L))}"
                    ChapterNowMode.ENDED -> "Ended"
                },
                color = Dim,
                fontSize = 11.sp,
                maxLines = 1,
            )
        }
        if (next != null) {
            Column(
                Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { onSeek(next.startMs) }
                    .semantics { contentDescription = "Next chapter: ${next.title}" }
                    .padding(6.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text("Next ⏭", color = Dim, fontSize = 11.sp)
                Text(clock(next.startMs), color = Ink, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
private fun ChapterFilmstrip(
    chapters: List<Chapter>,
    idx: Int,
    live: Int,
    positionMs: Long,
    durationMs: Long?,
    furthestMs: Long,
    frameSource: ChapterFrameSource,
    apiUrl: String?,
    onSeek: (Long) -> Unit,
    onSeeAll: () -> Unit,
) {
    val listState = rememberLazyListState()
    LaunchedEffect(idx) { listState.animateScrollToItem((idx - 1).coerceAtLeast(0)) }
    LazyRow(state = listState, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        itemsIndexed(chapters) { i, ch ->
            val current = i == live
            val watched = !current && isChapterWatched(ch, furthestMs, durationMs)
            Column(
                Modifier
                    .width(128.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(if (current) Brand.copy(alpha = 0.16f) else Color.Transparent)
                    .border(1.dp, if (current) Brand else Color.Transparent, RoundedCornerShape(10.dp))
                    .clickable { onSeek(ch.startMs) }
                    .padding(4.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                ChapterFrameTile(ch, i, frameSource.frameFor(ch, durationMs), apiUrl, watched, Modifier.fillMaxWidth(), startLabel = clock(ch.startMs))
                ChapterTitle(ch, i, dim = watched)
                if (current) {
                    Text(leftLabel(ch, positionMs, durationMs), color = Ink, fontSize = 11.sp)
                    ChapterProgressLine(chapterProgress(ch, positionMs, durationMs))
                } else {
                    Text(clock(chapterEndMs(ch, durationMs) - ch.startMs), color = Dim, fontSize = 11.sp)
                }
            }
        }
        item {
            Box(Modifier.width(88.dp).aspectRatio(16f / 9f), contentAlignment = Alignment.Center) {
                TextButton(onClick = onSeeAll) { Text("See all", color = Ink, fontSize = 12.sp) }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChapterListSheet(
    chapters: List<Chapter>,
    idx: Int,
    live: Int,
    positionMs: Long,
    durationMs: Long?,
    furthestMs: Long,
    frameSource: ChapterFrameSource,
    apiUrl: String?,
    onSeek: (Long) -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var watchedLead = 0
    while (watchedLead < idx && isChapterWatched(chapters[watchedLead], furthestMs, durationMs)) watchedLead++
    var unfolded by remember { mutableStateOf(false) }
    val fold = watchedLead >= 2 && !unfolded
    val longest = chapters.maxOf { chapterEndMs(it, durationMs) - it.startMs }.coerceAtLeast(1L)
    val total = durationMs ?: chapterEndMs(chapters.last(), null)
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState, containerColor = OverlayPanelBg) {
        LazyColumn(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item {
                Column(Modifier.padding(bottom = 4.dp)) {
                    Text("Chapters", color = Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    Text(
                        "${chapters.size} chapters · ${lengthWords(total)} · ${clock((total - positionMs).coerceAtLeast(0L))} left",
                        color = Dim,
                        fontSize = 12.sp,
                    )
                }
            }
            if (fold) {
                item {
                    Row(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Color.White.copy(alpha = 0.05f)).padding(horizontal = 12.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("Chapters 1–$watchedLead watched", color = Dim, fontSize = 13.sp, modifier = Modifier.weight(1f))
                        TextButton(onClick = { unfolded = true }) { Text("Show", color = Ink) }
                    }
                }
            }
            itemsIndexed(chapters) { i, ch ->
                if (fold && i < watchedLead) return@itemsIndexed
                val current = i == live
                val watched = !current && isChapterWatched(ch, furthestMs, durationMs)
                val len = chapterEndMs(ch, durationMs) - ch.startMs
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(if (current) Brand.copy(alpha = 0.16f) else Color.Transparent)
                        .clickable {
                            onSeek(ch.startMs)
                            onDismiss()
                        }
                        .padding(6.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ChapterFrameTile(ch, i, frameSource.frameFor(ch, durationMs), apiUrl, watched, Modifier.width(96.dp))
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        ChapterTitle(ch, i, dim = watched)
                        Text(
                            if (current) "Playing · ${leftLabel(ch, positionMs, durationMs)}" else "${clock(ch.startMs)} · ${clock(len)}",
                            color = if (current) Ink else Dim,
                            fontSize = 11.sp,
                        )
                        Box(Modifier.fillMaxWidth(len.toFloat() / longest).height(3.dp).clip(RoundedCornerShape(2.dp)).background(if (current) Brand else Line))
                    }
                }
            }
            item { Box(Modifier.height(24.dp)) }
        }
    }
}

private fun lengthWords(ms: Long): String {
    val mins = ms / 60_000L
    return if (mins >= 60) "${mins / 60} h ${mins % 60} min" else "$mins min"
}

@Composable
private fun ChapterTitle(chapter: Chapter, idx: Int, dim: Boolean = false) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(
            "${idx + 1} ${chapter.title}",
            color = if (dim) Dim else Ink,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        chapterTag(chapter.title)?.let { tag ->
            Text(
                tag,
                color = Ink,
                fontSize = 9.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.clip(RoundedCornerShape(50)).border(1.dp, GlassBorder, RoundedCornerShape(50)).padding(horizontal = 6.dp, vertical = 1.dp),
            )
        }
    }
}

@Composable
private fun ChapterProgressLine(fraction: Float) {
    Box(Modifier.fillMaxWidth().height(3.dp).clip(RoundedCornerShape(2.dp)).background(Line)) {
        Box(Modifier.fillMaxWidth(fraction).height(3.dp).background(Brand))
    }
}

/** A 16:9 chapter tile: the storyboard cell when it loads, else the chapter number on a tint. */
@Composable
private fun ChapterFrameTile(
    chapter: Chapter,
    idx: Int,
    frame: ChapterFrame?,
    apiUrl: String?,
    watched: Boolean,
    modifier: Modifier = Modifier,
    startLabel: String? = null,
) {
    val url = remember(apiUrl, frame?.url) { frame?.url?.let { resolveLoopbackThumbUrl(apiUrl, it) } }
    val sheet by produceState<ImageBitmap?>(initialValue = url?.let { LoopbackThumbCache.get(it) }, key1 = url) {
        value = url?.let { fetchLoopbackBitmap(it) }
    }
    Box(
        modifier
            .aspectRatio(16f / 9f)
            .clip(RoundedCornerShape(8.dp))
            .background(CardElevated)
            .semantics { contentDescription = "Chapter ${idx + 1}: ${chapter.title}" },
        contentAlignment = Alignment.Center,
    ) {
        Text("${idx + 1}", color = Dim, fontSize = 18.sp, fontWeight = FontWeight.Bold)
        val img = sheet
        if (img != null && frame != null) {
            Canvas(Modifier.fillMaxSize()) {
                // Sheets may come back at another size than the spec says; scale the crop with them.
                val scale = img.width.toFloat() / (frame.cols * frame.width)
                val src = IntOffset((frame.x * scale).toInt(), (frame.y * scale).toInt())
                val srcSize = IntSize(
                    (frame.width * scale).toInt().coerceAtMost(img.width - src.x),
                    (frame.height * scale).toInt().coerceAtMost(img.height - src.y),
                )
                if (srcSize.width > 0 && srcSize.height > 0) {
                    drawImage(img, srcOffset = src, srcSize = srcSize, dstSize = IntSize(size.width.toInt(), size.height.toInt()))
                }
            }
        }
        if (watched) {
            Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.45f)))
            Text(
                "✓",
                color = PearlInk,
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.align(Alignment.TopEnd).padding(4.dp).clip(RoundedCornerShape(50)).background(Pearl).padding(horizontal = 5.dp),
            )
        }
        if (startLabel != null) {
            Text(
                startLabel,
                color = Ink,
                fontSize = 10.sp,
                modifier = Modifier.align(Alignment.BottomStart).padding(4.dp).clip(RoundedCornerShape(4.dp)).background(Color.Black.copy(alpha = 0.6f)).padding(horizontal = 4.dp),
            )
        }
    }
}
