package com.peartube.receiver

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.spring
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.gestures.BringIntoViewSpec
import androidx.compose.foundation.gestures.LocalBringIntoViewSpec
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.LibraryTile
import com.peartube.app.VideoResumeInfo
import com.peartube.app.tileFactsLine
import com.peartube.player.tv.videoReturnCard
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Poster width on Home, where two rows share the screen, and in the rows of every other screen. */
val TvHomePosterWidth = 75.dp
val TvPosterWidth = 120.dp
val TvPosterGap = 14.dp

/** Where a page may start under the top bar. */
val TvNavBottom = 76.dp

/** The page margin, and the room a focus ring needs around its card. */
val TvPageInset = 54.dp
val TvRingRoom = 6.dp
private val TvRingGap = 2.dp
private val TvCardRadius = 8.dp

/** One spring opens the focused card, folds the last one and scrolls the row. */
private const val MOTION_STIFFNESS = Spring.StiffnessMediumLow
private const val MOTION_THRESHOLD = 0.001f
private val RowMotion = spring(stiffness = MOTION_STIFFNESS, visibilityThreshold = Offset(MOTION_THRESHOLD, MOTION_THRESHOLD))
private val ArtMotion = spring(stiffness = MOTION_STIFFNESS, visibilityThreshold = MOTION_THRESHOLD)

/** Where the focused card's left edge rests, as a part of the row's width: the pivot Android TV lists use. */
private const val FOCUS_PIVOT = 0.3f

/** The height of a [width] wide poster (2:3), and the width of a wide card (16:9) of that height. */
fun tvPosterHeight(width: Dp): Dp = width * 1.5f
fun tvWideWidth(posterWidth: Dp): Dp = tvPosterHeight(posterWidth) * (16f / 9f)

/** The width of a card when [columns] of them fill [available]. */
internal fun tvGridCardWidth(available: Dp, columns: Int): Dp = (available - TvPosterGap * (columns - 1)) / columns

/** Splits [count] cards into rows no wider than [available]. A card wider than that gets its own row. */
internal fun tvPackRows(count: Int, available: Dp, widthOf: (Int) -> Dp): List<IntRange> {
    val rows = ArrayList<IntRange>()
    var start = 0
    var used = 0.dp
    for (index in 0 until count) {
        val width = widthOf(index)
        // Half a dp of slack: the widths of a full row add up to [available] only after rounding.
        if (index > start && used + TvPosterGap + width > available + 0.5.dp) {
            rows += start until index
            start = index
            used = width
        } else {
            used += if (index == start) width else TvPosterGap + width
        }
    }
    if (start < count) rows += start until count
    return rows
}

/** A key for each card. A lazy row needs them unique, and a catalog can name a title twice. */
internal inline fun <T> tvCardKeys(items: List<T>, key: (T) -> String): List<String> {
    val seen = HashMap<String, Int>(items.size)
    return items.map { item ->
        val name = key(item)
        val times = seen.merge(name, 1, Int::plus) ?: 1
        if (times == 1) name else "$name#$times"
    }
}

/** An episode's code on a card: "S4 E3". */
internal fun tvEpisodeCode(season: Int?, episode: Int?): String =
    if (season != null && episode != null) "S$season E$episode" else ""

/** The card a row's focus returns to: the one it was left on, or the card that took its place. */
internal fun tvPosterLanding(keys: List<String>, lastKey: String?, lastIndex: Int): Int {
    val kept = if (lastKey == null) -1 else keys.indexOf(lastKey)
    return if (kept >= 0) kept else lastIndex.coerceIn(0, max(0, keys.lastIndex))
}

/**
 * How far the card at [index] is open, 0 to 1. [at] is the index the focus glides over, [entry] is 1 while the focus is
 * in the row, and [art] is 1 when the card has wide art to show.
 */
internal fun tvPosterOpen(index: Int, at: Float, entry: Float, art: Float): Float =
    (entry * art * max(0f, 1f - abs(at - index))).coerceIn(0f, 1f)

/** Card widths and scroll of a poster row, in px. [folded] is each card's width at rest, [viewport] the row inside its insets. */
internal class TvPosterRowGeometry(
    private val folded: IntArray,
    private val openWidth: Int,
    private val gap: Int,
    private val viewport: Int,
) {
    private val content = folded.sum() + gap * max(0, folded.size - 1)

    /** The middle of the card at [index] in a folded, unscrolled row, and the card whose middle is nearest to [center]. */
    fun center(index: Int): Int {
        var left = gap * index
        for (i in 0 until index) left += folded[i]
        return left + folded[index] / 2
    }

    fun nearest(center: Int): Int = folded.indices.minByOrNull { abs(center(it) - center) } ?: -1

    fun width(index: Int, open: Float): Int =
        folded[index] + (max(0, openWidth - folded[index]) * open).roundToInt()

    /** The scroll from the first card's left edge. It never passes either end of the row. */
    fun scroll(at: Float, entry: Float, art: (Int) -> Float): Int {
        if (folded.isEmpty() || viewport <= 0) return 0
        val place = at.coerceIn(0f, folded.lastIndex.toFloat())
        val from = place.toInt()
        val to = min(from + 1, folded.lastIndex)
        val start = scrollOn(from, entry * art(from))
        return (start + (scrollOn(to, entry * art(to)) - start) * (place - from)).roundToInt()
    }

    private fun scrollOn(index: Int, open: Float): Float {
        var leading = gap * index
        for (i in 0 until index) leading += folded[i]
        val end = content + width(index, open) - folded[index] - viewport
        return (leading - FOCUS_PIVOT * viewport).coerceIn(0f, max(0, end).toFloat())
    }

    /** Gives [place] the first card a row scrolled by [scroll] shows, and how far into that card the row starts. */
    inline fun anchor(scroll: Int, open: (Int) -> Float, place: (index: Int, offset: Int) -> Unit) {
        var left = 0
        for (index in 0 until size) {
            val step = width(index, open(index)) + spacing
            if (scroll < left + step || index == size - 1) return place(index, scroll - left)
            left += step
        }
    }

    val size: Int get() = folded.size
    val spacing: Int get() = gap
}

/** Where across a grid the focus is, shared by its rows so Up and Down keep it. */
class TvPosterColumn internal constructor(internal var center: Int = 0)

/** The focus, motion and scroll of one [TvPosterRow]. */
@Stable
internal class TvPosterRowState(
    private val scope: CoroutineScope,
    private val list: LazyListState,
    private val column: TvPosterColumn?,
    lastKey: String? = null,
    lastIndex: Int = 0,
) {
    var lastKey = lastKey
        private set
    var lastIndex = lastIndex
        private set
    var hasFocus = false
        private set

    // x is the index the focus glides over, y is 1 while the focus is in the row.
    private val motion = Animatable(Offset.Zero, Offset.VectorConverter)
    private val slots = HashMap<String, TvPosterSlot>()
    private var keys by mutableStateOf(emptyList<String>())
    private var geometry by mutableStateOf(TvPosterRowGeometry(IntArray(0), 0, 0, 0))

    fun update(keys: List<String>, geometry: TvPosterRowGeometry) {
        this.keys = keys
        this.geometry = geometry
        slots.keys.retainAll(keys.toSet())
    }

    fun slot(key: String, index: Int): TvPosterSlot =
        slots.getOrPut(key) { TvPosterSlot(this, key, index) }.also { it.index = index }

    fun landing(): TvPosterSlot? {
        val index = if (column != null) geometry.nearest(column.center) else tvPosterLanding(keys, lastKey, lastIndex)
        return keys.getOrNull(index)?.let(slots::get)
    }

    fun open(slot: TvPosterSlot): Float = tvPosterOpen(slot.index, motion.value.x, motion.value.y, slot.art.value)

    fun width(slot: TvPosterSlot): Int = geometry.width(slot.index, slot.open)

    fun focused(slot: TvPosterSlot) {
        lastKey = slot.key
        lastIndex = slot.index
        column?.center = geometry.center(slot.index)
        scope.launch { glide(slot.index) }
    }

    fun focusChanged(focus: Boolean) {
        if (hasFocus == focus) return
        hasFocus = focus
        if (!focus) scope.launch { motion.animateTo(Offset(motion.targetValue.x, 0f), RowMotion) { scroll() } }
    }

    private suspend fun glide(index: Int) {
        val at = index.toFloat()
        // Into a folded row, the card opens where it is instead of gliding from the last one.
        if (motion.value.y == 0f && !motion.isRunning) motion.snapTo(Offset(at, 0f))
        motion.animateTo(Offset(at, 1f), RowMotion) { scroll() }
    }

    /** Follows the remembered card when [keys] change. A focused card that left gives the focus to the card in its place. */
    suspend fun follow(hadFocus: Boolean) {
        if (keys.isEmpty()) return
        val index = tvPosterLanding(keys, lastKey, lastIndex)
        val removed = hadFocus && keys[index] != lastKey
        if (motion.targetValue.x != index.toFloat()) {
            motion.snapTo(Offset(index.toFloat(), motion.value.y))
            scroll()
            if (removed) {
                // The card in its place is laid out before it can take the focus.
                withFrameNanos {}
            }
            motion.animateTo(Offset(index.toFloat(), if (hasFocus) 1f else 0f), RowMotion) { scroll() }
        } else {
            scroll()
        }
    }

    /** Moves the focus to the card that took the place of a removed focused card. */
    suspend fun refocus() {
        withFrameNanos {}
        runCatching { slots[keys[tvPosterLanding(keys, lastKey, lastIndex)]]?.requester?.requestFocus() }
    }

    suspend fun showWide(slot: TvPosterSlot, ready: Boolean) {
        when {
            !ready -> slot.art.snapTo(0f)
            tvPosterOpen(slot.index, motion.value.x, motion.value.y, 1f) == 0f -> slot.art.snapTo(1f)
            else -> slot.art.animateTo(1f, ArtMotion) { scroll() }
        }
        scroll()
    }

    private fun scroll() {
        if (geometry.size == 0 || keys.size != geometry.size) return
        val target = geometry.scroll(motion.value.x, motion.value.y) { slots[keys[it]]?.art?.value ?: 0f }
        geometry.anchor(target, { slots[keys[it]]?.open ?: 0f }) { index, offset -> list.requestScrollToItem(index, offset) }
    }
}

/** One card's place in a [TvPosterRow]. */
@Stable
class TvPosterSlot internal constructor(private val row: TvPosterRowState, internal val key: String, index: Int) {
    internal var index by mutableIntStateOf(index)
    internal val art = Animatable(0f)

    /** Focuses this card: the return target of a menu opened from it. */
    val requester = FocusRequester()

    /** How far the card is open, 0 to 1. Read it in layout or draw: it changes on every frame of a focus move. */
    val open: Float by derivedStateOf { row.open(this) }

    internal val width: Int get() = row.width(this)

    /** Call when the card takes the focus. */
    fun onFocused() = row.focused(this)

    internal suspend fun showWide(ready: Boolean) = row.showWide(this, ready)
}

@OptIn(ExperimentalFoundationApi::class)
private object NoAutoScroll : BringIntoViewSpec {
    override fun calculateScrollDistance(offset: Float, size: Float, containerSize: Float): Float = 0f
}

/**
 * A row of posters in which the focused card opens to 16:9 and the others make room. The focus comes back to the card it
 * was left on, or to [column] in a grid. Every child of [card] must use its slot: [TvPosterCard] does.
 *
 * [bleed] draws the row past its parent by the insets, so cards line up with the parent's edges and still have room for a
 * focus ring. [cardWidthOf] is the width at rest of a card that is no poster.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TvPosterRow(
    keys: List<String>,
    modifier: Modifier = Modifier,
    cardWidth: Dp = TvPosterWidth,
    gap: Dp = TvPosterGap,
    insetStart: Dp = TvPageInset,
    insetEnd: Dp = TvPageInset,
    bleed: Boolean = false,
    column: TvPosterColumn? = null,
    cardWidthOf: (Int) -> Dp = { cardWidth },
    card: @Composable (index: Int, slot: TvPosterSlot) -> Unit,
) {
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val list = rememberLazyListState()
    val state = rememberSaveable(
        saver = listSaver<TvPosterRowState, Any>(
            save = { listOf(it.lastKey.orEmpty(), it.lastIndex) },
            restore = { TvPosterRowState(scope, list, column, (it[0] as String).ifEmpty { null }, it[1] as Int) },
        ),
    ) { TvPosterRowState(scope, list, column) }
    var width by remember { mutableIntStateOf(0) }
    val folded = with(density) { keys.indices.map { cardWidthOf(it).roundToPx() } }
    val geometry = remember(folded, cardWidth, gap, insetStart, insetEnd, width, density) {
        with(density) {
            TvPosterRowGeometry(
                folded = folded.toIntArray(),
                openWidth = tvWideWidth(cardWidth).roundToPx(),
                gap = gap.roundToPx(),
                viewport = width - insetStart.roundToPx() - insetEnd.roundToPx(),
            )
        }
    }
    SideEffect { state.update(keys, geometry) }
    // Read while the new cards compose, before the old focused card leaves the row.
    val hadFocus = remember(keys) { state.hasFocus }
    LaunchedEffect(keys) { if (hadFocus && state.lastKey !in keys && keys.isNotEmpty()) state.refocus() }
    LaunchedEffect(keys, geometry) { state.follow(hadFocus) }

    CompositionLocalProvider(LocalBringIntoViewSpec provides NoAutoScroll) {
        LazyRow(
            state = list,
            modifier = modifier
                .fillMaxWidth()
                .then(if (bleed) Modifier.bleed(insetStart, insetEnd) else Modifier)
                .focusProperties { onEnter = { runCatching { state.landing()?.requester?.requestFocus() } } }
                .focusGroup()
                .onFocusChanged { state.focusChanged(it.hasFocus) }
                .onSizeChanged { width = it.width },
            horizontalArrangement = Arrangement.spacedBy(gap),
            contentPadding = PaddingValues(start = insetStart, end = insetEnd, top = TvRingRoom, bottom = TvRingRoom),
        ) {
            items(count = keys.size, key = { keys[it] }) { index -> card(index, state.slot(keys[index], index)) }
        }
    }
}

/** The focused row of a browse screen. The screen lands there again after a detail page, a menu or the navigation. */
@Stable
class TvBrowseFocus internal constructor(row: String?) {
    /** The key of the row that has or last had the focus, or null when it was on the controls above the rows. */
    var row by mutableStateOf(row)
        private set
    private val requesters = HashMap<String, FocusRequester>()
    private var hasFocus = false

    /** For a [TvPosterRow]'s modifier. */
    fun row(key: String): Modifier = Modifier
        .focusRequester(requesters.getOrPut(key, ::FocusRequester))
        .onFocusChanged { if (it.hasFocus) row = key }

    /** For the filters and buttons above the rows. */
    fun controls(): Modifier = Modifier.onFocusChanged { if (it.hasFocus) row = null }

    /**
     * Focuses the remembered row, or [first] when there is none. False when neither is on screen. A row that has the
     * focus keeps it: a second request would move it from the remembered card to the first one.
     */
    fun land(first: String? = null): Boolean = (hasFocus && row != null) || focus(row) || focus(first)

    /** Lands like [land] once the rows are laid out. False when they are not within a few frames. */
    suspend fun landWhenShown(first: String? = null): Boolean {
        if (row == null && first == null) return false
        repeat(LAND_FRAMES) {
            if (land(first)) return true
            withFrameNanos {}
        }
        return false
    }

    private fun focus(key: String?): Boolean {
        val requester = requesters[key ?: return false] ?: return false
        return runCatching { requester.requestFocus() }.getOrDefault(false)
    }

    /** For the box around the screen: a focus that enters it goes to the remembered row. */
    fun screen(first: String? = null): Modifier = Modifier
        .onFocusChanged { hasFocus = it.hasFocus }
        .focusProperties { onEnter = { land(first) } }
        .focusGroup()
}

private const val LAND_FRAMES = 6

@Composable
fun rememberTvBrowseFocus(): TvBrowseFocus =
    rememberSaveable(saver = Saver<TvBrowseFocus, String>({ it.row.orEmpty() }, { TvBrowseFocus(it.ifEmpty { null }) })) {
        TvBrowseFocus(null)
    }

/** Holds the focused row in one place, [lead] below the top, while the others scroll past it. */
@OptIn(ExperimentalFoundationApi::class)
private class RowInPlace(private val lead: Float) : BringIntoViewSpec {
    override fun calculateScrollDistance(offset: Float, size: Float, containerSize: Float): Float = offset - lead
}

private val TvShelfHeading = 34.dp

/** The shelves of a browse screen: the focused one stays in place under what is above, with its heading. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TvShelfColumn(modifier: Modifier = Modifier, state: LazyListState = rememberLazyListState(), content: LazyListScope.() -> Unit) {
    val lead = with(LocalDensity.current) { (TvShelfHeading + TvRingRoom).toPx() }
    CompositionLocalProvider(LocalBringIntoViewSpec provides remember(lead) { RowInPlace(lead) }) {
        LazyColumn(state = state, modifier = modifier, contentPadding = PaddingValues(bottom = 18.dp), content = content)
    }
}

/** A heading over a [TvPosterRow]. [hint] says what OK does, on the row the focus is in. */
@Composable
fun TvShelf(key: String, title: String, focus: TvBrowseFocus, hint: String, row: @Composable () -> Unit) {
    Column {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(TvShelfHeading)
                .padding(start = TvPageInset, end = TvPageInset, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = title,
                color = TvWhite,
                fontSize = 17.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (focus.row == key) {
                Text(text = hint, color = TvInk, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
            }
        }
        row()
    }
}

/**
 * A grid of posters in rows that open like a [TvPosterRow]. [columns] posters fill a row. A card that is [wide] at rest,
 * such as a video with only a 16:9 picture, takes the room of an open one. In [focus] a row's key is its number, "0" first.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TvPosterGrid(
    keys: List<String>,
    focus: TvBrowseFocus,
    modifier: Modifier = Modifier,
    state: LazyListState = rememberLazyListState(),
    columns: Int = 7,
    insetEnd: Dp = TvPageInset,
    wide: (Int) -> Boolean = { false },
    loadingMore: Boolean = false,
    card: @Composable (index: Int, slot: TvPosterSlot, width: Dp) -> Unit,
) {
    val column = rememberSaveable(saver = Saver<TvPosterColumn, Int>({ it.center }, { TvPosterColumn(it) })) { TvPosterColumn() }
    val top = TvRingRoom
    val lead = with(LocalDensity.current) { (top + TvRingRoom).toPx() }
    BoxWithConstraints(modifier) {
        val available = maxWidth - TvPageInset - insetEnd
        val poster = tvGridCardWidth(available, columns)
        fun widthOf(index: Int) = if (wide(index)) tvWideWidth(poster) else poster
        val rows = tvPackRows(keys.size, available, ::widthOf)
        CompositionLocalProvider(LocalBringIntoViewSpec provides remember(lead) { RowInPlace(lead) }) {
            LazyColumn(
                state = state,
                modifier = Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(6.dp),
                contentPadding = PaddingValues(top = top, bottom = 18.dp),
            ) {
                items(rows.size, key = { it }) { at ->
                    val row = rows[at]
                    TvPosterRow(
                        keys = keys.subList(row.first, row.last + 1),
                        modifier = focus.row(at.toString()),
                        cardWidth = poster,
                        insetEnd = insetEnd,
                        column = column,
                        cardWidthOf = { widthOf(row.first + it) },
                    ) { index, slot ->
                        val place = row.first + index
                        card(place, slot, widthOf(place))
                    }
                }
                if (loadingMore) {
                    item(key = "loading_more") {
                        Box(Modifier.fillMaxWidth().padding(14.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(color = TvAccent, strokeWidth = 2.dp, modifier = Modifier.size(22.dp))
                        }
                    }
                }
            }
        }
    }
}

private fun Modifier.bleed(start: Dp, end: Dp): Modifier = layout { measurable, constraints ->
    val left = start.roundToPx()
    val wide = constraints.maxWidth + left + end.roundToPx()
    val placeable = measurable.measure(constraints.copy(minWidth = wide, maxWidth = wide))
    layout(constraints.maxWidth, placeable.height) { placeable.place(-left, 0) }
}

/** Gives a card its place and width in a [TvPosterRow]. */
private fun Modifier.posterSlot(slot: TvPosterSlot): Modifier = focusRequester(slot.requester)
    .layout { measurable, constraints ->
        val now = slot.width
        val placeable = measurable.measure(constraints.copy(minWidth = now, maxWidth = now))
        layout(now, placeable.height) { placeable.place(0, 0) }
    }

/** The violet ring around a focused card, outside its art. */
fun Modifier.tvFocusRing(focused: Boolean, radius: Dp = TvCardRadius): Modifier =
    if (!focused) {
        this
    } else {
        drawBehind {
            val stroke = TvStrokeTvFocus.toPx()
            val out = TvRingGap.toPx() + stroke / 2
            drawRoundRect(
                color = TvBrandRing,
                topLeft = Offset(-out, -out),
                size = Size(size.width + 2 * out, size.height + 2 * out),
                cornerRadius = CornerRadius(radius.toPx() + out),
                style = Stroke(stroke),
            )
        }
    }

/**
 * A movie or show in a [TvPosterRow]: a 2:3 poster that opens to its [wideUrl] art while focused. Without wide art, or
 * until it loads, the focused card stays a poster with the ring.
 *
 * [pill] (an episode code or a copy count) and [progress] show on the folded and the open card. With [showLabels] the
 * title stands below the card, else over the open one.
 */
@Composable
fun TvPosterCard(
    slot: TvPosterSlot,
    title: String,
    subtitle: String,
    posterUrl: String,
    wideUrl: String,
    monogram: String,
    seed: Long,
    thumbLookupKey: String,
    modifier: Modifier = Modifier,
    width: Dp = TvPosterWidth,
    height: Dp = tvPosterHeight(width),
    posterFallbackUrl: String = "",
    wideFallbackUrl: String = "",
    legacyCacheUrls: List<String> = emptyList(),
    pill: String = "",
    progress: Float? = null,
    showLabels: Boolean = true,
    onFocused: () -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val wide = rememberTvWideArt(wideUrl, wideFallbackUrl, legacyCacheUrls, load = focused)
    LaunchedEffect(slot, wide != null) { slot.showWide(wide != null) }
    val shape = RoundedCornerShape(TvCardRadius)
    val isWide = width > height

    Column(
        modifier = modifier
            .posterSlot(slot)
            .videoReturnCard()
            .tvClickable(
                onFocused = {
                    slot.onFocused()
                    onFocused()
                },
                onFocusChange = { focused = it },
                onLongClick = onLongClick,
                onClick = onClick,
            ),
        verticalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(height)
                .tvFocusRing(focused),
        ) {
            Box(Modifier.matchParentSize().clip(shape)) {
                if (wide != null) {
                    Image(
                        bitmap = wide,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.matchParentSize(),
                    )
                }
                TvPosterImage(
                    url = posterUrl,
                    fallbackUrl = posterFallbackUrl,
                    legacyCacheUrls = legacyCacheUrls,
                    fallbackTitle = title,
                    monogram = monogram,
                    seed = seed,
                    thumbLookupKey = thumbLookupKey,
                    maxWidthPx = if (isWide) TvImageCache.THUMB_16_9_MAX_W else TvImageCache.POSTER_MAX_W,
                    maxHeightPx = if (isWide) TvImageCache.THUMB_16_9_MAX_H else TvImageCache.POSTER_MAX_H,
                    modifier = Modifier
                        .align(Alignment.Center)
                        .requiredWidth(width)
                        .fillMaxHeight()
                        .graphicsLayer { alpha = 1f - slot.open },
                )
                if (progress != null) {
                    Box(Modifier.matchParentSize().background(TvCardScrim))
                }
                if (wide != null && !showLabels) {
                    TvOpenCardTitle(
                        title = title,
                        subtitle = subtitle,
                        bottom = if (progress != null) 20.dp else 9.dp,
                        modifier = Modifier.matchParentSize().graphicsLayer { alpha = slot.open },
                    )
                }
                if (progress != null) {
                    TvCardProgress(progress, Modifier.align(Alignment.BottomStart))
                }
                if (pill.isNotEmpty()) {
                    Text(
                        text = pill,
                        color = TvWhite,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        modifier = Modifier
                            .align(Alignment.TopStart)
                            .padding(6.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(TvBg.copy(alpha = 0.84f))
                            .padding(horizontal = 6.dp, vertical = 1.dp),
                    )
                }
                Box(Modifier.matchParentSize().border(TvStrokeHairline, TvArtEdge, shape))
            }
        }
        if (showLabels) {
            // Both lines always take their height, so rows below stay in place while other cards scroll in.
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = title,
                    color = if (focused) TvWhite else TvInk.copy(alpha = 0.92f),
                    fontSize = 13.sp,
                    fontWeight = if (focused) FontWeight.Bold else FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = subtitle.ifBlank { " " },
                    color = TvDim,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

private val TvCardScrim = Brush.verticalGradient(0.55f to Color.Transparent, 1f to TvBlack.copy(alpha = 0.72f))

/** Title and facts over an open card's art. It keeps the open card's text layout while the card is still narrow. */
@Composable
private fun TvOpenCardTitle(title: String, subtitle: String, bottom: Dp, modifier: Modifier) {
    Box(modifier.background(TvCardScrim), contentAlignment = Alignment.BottomStart) {
        Column(Modifier.padding(start = 9.dp, end = 9.dp, bottom = bottom)) {
            Text(
                text = title,
                color = TvWhite,
                fontSize = 14.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitle.isNotBlank()) {
                Text(
                    text = subtitle,
                    color = TvInk,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun TvCardProgress(progress: Float, modifier: Modifier) {
    Box(
        modifier
            .padding(start = 7.dp, end = 7.dp, bottom = 7.dp)
            .fillMaxWidth()
            .height(4.dp)
            .clip(RoundedCornerShape(2.dp))
            .background(TvWhite.copy(alpha = 0.35f)),
    ) {
        Box(
            Modifier
                .fillMaxWidth(progress.coerceIn(0.03f, 1f))
                .fillMaxHeight()
                .background(TvBrand),
        )
    }
}

/** The card at the end of a row that opens all of it. [detail] says what "all" is. */
@Composable
fun TvSeeAllCard(
    slot: TvPosterSlot,
    label: String,
    detail: String,
    width: Dp = TvPosterWidth,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .posterSlot(slot)
            .height(tvPosterHeight(width))
            .tvFocusRing(focused)
            .clip(RoundedCornerShape(TvCardRadius))
            .background(TvCardElevated)
            .videoReturnCard()
            .tvClickable(onFocused = slot::onFocused, onFocusChange = { focused = it }, onClick = onClick)
            .padding(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
    ) {
        Text(
            text = label,
            color = TvWhite,
            fontSize = 12.sp,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center,
            maxLines = 2,
        )
        Text(
            text = detail,
            color = TvDim,
            fontSize = 10.sp,
            textAlign = TextAlign.Center,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** A started library title in "Continue watching": its progress, and the episode to resume. */
@Composable
fun TvContinueCard(
    slot: TvPosterSlot,
    item: VideoResumeInfo,
    apiUrl: String?,
    failClosed: Boolean,
    width: Dp = TvPosterWidth,
    onFocused: () -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val left = (item.progress.durationMs - item.progress.positionMs).takeIf { item.progress.durationMs > 0L && it > 0L }
    TvLibraryCard(
        slot = slot,
        tile = item.tile,
        apiUrl = apiUrl,
        failClosed = failClosed,
        width = width,
        subtitle = listOfNotNull(
            item.entry.year?.takeIf { it.isNotBlank() },
            left?.let { "${TvClockLogic.formatDurationShort(it)} left" },
        ).joinToString(" · "),
        pill = tvEpisodeCode(item.entry.season, item.entry.episode),
        progress = item.fraction,
        showLabels = false,
        onFocused = onFocused,
        onLongClick = onLongClick,
        onClick = onClick,
    )
}

/** Whether a watched item is a movie or show, with a poster, and not a video with only a 16:9 picture. */
fun tvHasPoster(item: TvRecentWatchItem): Boolean = item.imdbId.isNotBlank()

/** A watched movie, show or video. A video keeps its 16:9 picture: [width] is the card's width at rest. */
@Composable
fun TvRecentCard(
    slot: TvPosterSlot,
    item: TvRecentWatchItem,
    apiUrl: String?,
    failClosed: Boolean,
    width: Dp,
    subtitle: String,
    modifier: Modifier = Modifier,
    showLabels: Boolean = true,
    onFocused: () -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val hasPoster = tvHasPoster(item)
    val (imageUrl, imageFallback) = remember(item, apiUrl, failClosed) {
        if (hasPoster) {
            TvImageCache.resolvePosterUrl(null, item.imdbId, apiUrl, failClosed) to ""
        } else {
            TvImageCache.resolveRecentWatchImageUrls(item, apiUrl, failClosed)
        }
    }
    val (wideUrl, wideFallback) = remember(item, apiUrl, failClosed) {
        if (hasPoster) TvImageCache.resolveRecentWatchBackdropUrls(item, apiUrl, failClosed) else "" to ""
    }
    val legacyCacheUrls = remember(item, apiUrl) { TvImageCache.legacyLoopbackUrlsFor(item) }
    TvPosterCard(
        slot = slot,
        title = item.title,
        subtitle = subtitle,
        posterUrl = imageUrl,
        wideUrl = wideUrl,
        monogram = item.title.take(2).uppercase(Locale.ROOT),
        seed = item.id.hashCode().toLong(),
        thumbLookupKey = item.imdbId.ifBlank { item.id },
        modifier = modifier,
        width = width,
        height = if (hasPoster) tvPosterHeight(width) else width * (9f / 16f),
        posterFallbackUrl = imageFallback,
        wideFallbackUrl = wideFallback,
        legacyCacheUrls = legacyCacheUrls,
        pill = tvEpisodeCode(item.season, item.episode).ifEmpty {
            if (!hasPoster && item.source.isNotBlank()) tvSourceDisplayLabel(item.source) else ""
        },
        progress = item.progressFraction.takeIf { it > 0.01f },
        showLabels = showLabels,
        onFocused = onFocused,
        onLongClick = onLongClick,
        onClick = onClick,
    )
}

/** An album. Its square sleeve never opens. */
@Composable
fun TvAlbumCard(
    slot: TvPosterSlot,
    album: LibraryTile,
    width: Dp,
    modifier: Modifier = Modifier,
    onFocused: () -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    TvPosterCard(
        slot = slot,
        title = album.album.ifBlank { album.title },
        subtitle = album.artist.ifBlank { tileFactsLine(album) },
        posterUrl = "",
        wideUrl = "",
        monogram = album.monogramText,
        seed = album.seed,
        thumbLookupKey = album.key,
        modifier = modifier,
        width = width,
        height = width,
        onFocused = onFocused,
        onLongClick = onLongClick,
        onClick = onClick,
    )
}

private fun copiesPill(copies: Int): String = if (copies > 1) copies.toString() else ""

/** A catalog title in a [TvPosterRow]. */
@Composable
fun TvCatalogCard(
    slot: TvPosterSlot,
    item: CatalogBrowseItem,
    apiUrl: String?,
    failClosed: Boolean,
    modifier: Modifier = Modifier,
    width: Dp = TvPosterWidth,
    showLabels: Boolean = true,
    onFocused: () -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val posterUrl = remember(item.poster, item.imdbId, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(item.poster, item.imdbId, apiUrl, failClosed)
    }
    val wideUrl = remember(item.backdrop, item.imdbId, apiUrl, failClosed) {
        TvImageCache.resolveBackdropUrl(item.backdrop, item.imdbId, apiUrl, failClosed)
    }
    TvPosterCard(
        slot = slot,
        title = item.title,
        subtitle = listOfNotNull(
            item.year?.toString(),
            item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" },
        ).joinToString(" · ").ifBlank { if (item.isSeries) "Series" else "Movie" },
        posterUrl = posterUrl,
        wideUrl = wideUrl,
        monogram = item.title.take(2).uppercase(Locale.ROOT),
        seed = item.imdbId.hashCode().toLong(),
        thumbLookupKey = item.imdbId,
        modifier = modifier,
        width = width,
        pill = copiesPill(item.libraryCopies),
        showLabels = showLabels,
        onFocused = onFocused,
        onLongClick = onLongClick,
        onClick = onClick,
    )
}

/** A library movie, show or clip in a [TvPosterRow]. Albums use [TvAlbumCard]. */
@Composable
fun TvLibraryCard(
    slot: TvPosterSlot,
    tile: LibraryTile,
    apiUrl: String?,
    failClosed: Boolean,
    modifier: Modifier = Modifier,
    width: Dp = TvPosterWidth,
    subtitle: String = tileFactsLine(tile),
    pill: String = copiesPill(tile.items.size),
    progress: Float? = null,
    showLabels: Boolean = true,
    onFocused: () -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val posterUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(null, tile.imdb, apiUrl, failClosed)
    }
    val wideUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolveBackdropUrl(null, tile.imdb, apiUrl, failClosed)
    }
    TvPosterCard(
        slot = slot,
        title = tile.title,
        subtitle = subtitle,
        posterUrl = posterUrl,
        wideUrl = wideUrl,
        monogram = tile.monogramText,
        seed = tile.seed,
        thumbLookupKey = tile.imdb ?: tile.key,
        modifier = modifier,
        width = width,
        pill = pill,
        progress = progress,
        showLabels = showLabels,
        onFocused = onFocused,
        onLongClick = onLongClick,
        onClick = onClick,
    )
}
