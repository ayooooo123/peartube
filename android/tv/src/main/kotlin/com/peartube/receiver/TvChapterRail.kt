package com.peartube.receiver

import android.view.KeyEvent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.peartube.app.ChapterFrame
import com.peartube.app.ChapterFrameSource
import com.peartube.app.ExternalImageCache
import com.peartube.app.chapterEndMs
import com.peartube.app.chapterSegments
import com.peartube.app.chapterTag
import com.peartube.app.currentChapterIndex
import com.peartube.app.shownChapterIndex
import com.peartube.app.isChapterWatched
import com.peartube.app.player.Chapter
import com.peartube.app.resolveLoopbackThumbUrl
import com.peartube.shared.clock

/** Design C chapter rail: a D-pad row of chapter cards over the bottom of the picture. OK seeks; Up or Back closes. */
@Composable
internal fun TvChapterRail(
    chapters: List<Chapter>,
    positionMs: Long,
    durationMs: Long?,
    furthestMs: Long,
    frameSource: ChapterFrameSource,
    apiUrl: String?,
    onSeek: (Long) -> Unit,
    onClose: () -> Unit,
) {
    // `current` is the chapter the position is in (-1 in uncovered time); focus starts on the one a Now
    // card would name, so the rail never opens on a chapter that has not started as if it were playing.
    val current = currentChapterIndex(chapters, positionMs)
    val initial = shownChapterIndex(chapters, positionMs).coerceAtLeast(0)
    var focusedIdx by remember { mutableIntStateOf(initial) }
    val requesters = remember(chapters.size) { List(chapters.size) { FocusRequester() } }
    val listState = rememberLazyListState(initialFirstVisibleItemIndex = (initial - 1).coerceAtLeast(0))
    LaunchedEffect(Unit) { runCatching { requesters[initial].requestFocus() } }
    val segments = remember(chapters, durationMs) { chapterSegments(chapters, durationMs) }
    val clockState = LocalTvClock.current
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Box(
            Modifier
                .fillMaxSize()
                .background(Brush.verticalGradient(0.45f to Color.Transparent, 1f to TvBlack.copy(alpha = 0.92f)))
                .onPreviewKeyEvent { ev ->
                    if (ev.type == KeyEventType.KeyDown && ev.nativeKeyEvent.keyCode == KeyEvent.KEYCODE_DPAD_UP) {
                        onClose()
                        true
                    } else {
                        false
                    }
                },
            contentAlignment = Alignment.BottomStart,
        ) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                val ch = chapters[focusedIdx.coerceIn(0, chapters.lastIndex)]
                val lenMs = chapterEndMs(ch, durationMs) - ch.startMs
                val header = buildString {
                    append("${ch.title}  ${clock(ch.startMs)} · ${clock(lenMs)}")
                    when {
                        ch.startMs > positionMs -> {
                            append(" · starts in ${clock(ch.startMs - positionMs)}")
                            clockState.endsAtText(chapterEndMs(ch, durationMs) - positionMs)?.let { append(" · $it") }
                        }
                        focusedIdx == current -> clockState.endsAtText(chapterEndMs(ch, durationMs) - positionMs)?.let { append(" · $it") }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("${focusedIdx + 1}", color = TvPearlInk, fontSize = 16.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clip(RoundedCornerShape(50)).background(TvPearl).padding(horizontal = 10.dp, vertical = 2.dp))
                    Text(header, color = TvInk, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                // The transport bar above the rail: the focused chapter's segment lights up as focus moves.
                if (segments.isNotEmpty()) {
                    val playedFrac = durationMs?.takeIf { it > 0L }?.let { (positionMs.toFloat() / it).coerceIn(0f, 1f) } ?: 0f
                    Canvas(Modifier.fillMaxWidth().height(14.dp)) {
                        val h = 6.dp.toPx()
                        val lift = 3.dp.toPx()
                        val y = (size.height - h) / 2f
                        val half = 1.5.dp.toPx()
                        val playedX = size.width * playedFrac
                        segments.forEachIndexed { i, seg ->
                            val from = seg.from * size.width + if (i > 0) half else 0f
                            val to = seg.to * size.width - if (i < segments.lastIndex) half else 0f
                            if (to <= from) return@forEachIndexed
                            val lit = seg.chapter >= 0 && seg.chapter == focusedIdx
                            val top = if (lit) y - lift else y
                            val height = if (lit) h + 2 * lift else h
                            drawRect(if (lit) TvPearl else TvWhite.copy(alpha = 0.24f), Offset(from, top), Size(to - from, height))
                            val played = minOf(to, playedX)
                            if (played > from) drawRect(if (lit) TvBrand else TvBrand.copy(alpha = 0.85f), Offset(from, top), Size(played - from, height))
                        }
                    }
                }
                LazyRow(
                    state = listState,
                    horizontalArrangement = Arrangement.spacedBy(18.dp),
                    contentPadding = PaddingValues(vertical = 14.dp, horizontal = 12.dp),
                ) {
                    itemsIndexed(chapters) { i, chapter ->
                        var focused by remember { mutableStateOf(false) }
                        val watched = i != current && isChapterWatched(chapter, furthestMs, durationMs)
                        Column(
                            Modifier
                                .width(220.dp)
                                .focusRequester(requesters[i])
                                .graphicsLayer {
                                    val s = if (focused) 1.1f else 1f
                                    scaleX = s
                                    scaleY = s
                                }
                                .tvClickable(
                                    onFocusChange = {
                                        focused = it
                                        if (it) focusedIdx = i
                                    },
                                    onClick = { onSeek(chapter.startMs) },
                                ),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            TvChapterFrameTile(
                                chapter = chapter,
                                idx = i,
                                frame = frameSource.frameFor(chapter, durationMs),
                                apiUrl = apiUrl,
                                watched = watched,
                                focused = focused,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    "${i + 1} ${chapter.title}",
                                    color = if (focused) TvInk else if (watched) TvDim else TvInk.copy(alpha = 0.86f),
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                chapterTag(chapter.title)?.let { tag ->
                                    Text(tag, color = TvInk, fontSize = 11.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clip(RoundedCornerShape(50)).border(1.dp, TvWhite.copy(alpha = 0.3f), RoundedCornerShape(50)).padding(horizontal = 7.dp, vertical = 1.dp))
                                }
                            }
                            if (i == current) {
                                val len = (chapterEndMs(chapter, durationMs) - chapter.startMs).coerceAtLeast(1L)
                                val frac = ((positionMs - chapter.startMs).toFloat() / len).coerceIn(0f, 1f)
                                Box(Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)).background(TvWhite.copy(alpha = 0.24f))) {
                                    Box(Modifier.fillMaxWidth(frac).height(4.dp).background(TvBrand))
                                }
                            }
                        }
                    }
                }
                Text("◀▶ Chapter    OK Play from here    ▲ Back to controls", color = TvDim, fontSize = 13.sp)
            }
        }
    }
}

/** A 16:9 chapter tile: the storyboard cell when it loads, else the chapter number on a tint. */
@Composable
internal fun TvChapterFrameTile(
    chapter: Chapter,
    idx: Int,
    frame: ChapterFrame?,
    apiUrl: String?,
    watched: Boolean,
    focused: Boolean,
    modifier: Modifier = Modifier,
) {
    val url = remember(apiUrl, frame?.url) { frame?.url?.let { resolveLoopbackThumbUrl(apiUrl, it) } }
    val sheet by produceState<ImageBitmap?>(initialValue = url?.let { ExternalImageCache.get(it, SHEET_MAX_PX, SHEET_MAX_PX) }, key1 = url) {
        value = url?.let { ExternalImageCache.load(it, SHEET_MAX_PX, SHEET_MAX_PX) }
    }
    Box(
        modifier
            .aspectRatio(16f / 9f)
            .clip(RoundedCornerShape(12.dp))
            .background(TvCardElevated)
            .border(if (focused) 3.dp else 1.dp, if (focused) TvPearl else TvWhite.copy(alpha = 0.12f), RoundedCornerShape(12.dp)),
        contentAlignment = Alignment.Center,
    ) {
        Text("${idx + 1}", color = TvDim, fontSize = 28.sp, fontWeight = FontWeight.Bold)
        val img = sheet
        if (img != null && frame != null) {
            Canvas(Modifier.fillMaxSize()) {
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
            Box(Modifier.fillMaxSize().background(TvBlack.copy(alpha = 0.45f)))
            Text("✓", color = TvPearlInk, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.align(Alignment.TopEnd).padding(6.dp).clip(RoundedCornerShape(50)).background(TvPearl).padding(horizontal = 6.dp))
        }
        Text(
            clock(chapter.startMs),
            color = TvInk,
            fontSize = 12.sp,
            modifier = Modifier.align(Alignment.BottomStart).padding(6.dp).clip(RoundedCornerShape(4.dp)).background(TvBlack.copy(alpha = 0.6f)).padding(horizontal = 5.dp),
        )
    }
}

private const val SHEET_MAX_PX = 1600
