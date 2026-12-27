package com.peartube.receiver

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.BringIntoViewSpec
import androidx.compose.foundation.gestures.LocalBringIntoViewSpec
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.player.tv.videoReturnCard
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

private val ButtonHeight = 40.dp
private val EpisodeWidth = 158.dp

/** Text that starts a detail page never runs under the art's subject. */
private val CopyWidth = 540.dp

/** A pill that turns pearl under the focus. [value] follows the label; [progress] fills the pill from the left. */
@Composable
internal fun TvActionButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    glyph: TvGlyph? = null,
    value: String = "",
    progress: Float = 0f,
    busy: Boolean = false,
) {
    var focused by remember { mutableStateOf(false) }
    val ink = if (focused) TvPearlInk else TvInk
    val fill = TvBrand.copy(alpha = if (focused) 1f else 0.42f)
    Row(
        modifier = modifier
            .height(ButtonHeight)
            .tvFocusRing(focused, ButtonHeight / 2)
            .clip(CircleShape)
            .background(if (focused) TvPearl else TvCard)
            .drawBehind { if (progress > 0f) drawRect(fill, size = Size(size.width * progress.coerceAtMost(1f), size.height)) }
            .tvClickable(busy = busy, onFocusChange = { focused = it }, onClick = onClick)
            .padding(horizontal = 18.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (busy) {
            CircularProgressIndicator(color = ink, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
        } else if (glyph != null) {
            TvGlyphIcon(glyph = glyph, tint = ink, size = 16.dp)
        }
        Text(label, color = ink, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1)
        if (value.isNotEmpty()) Text(value, color = ink, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1)
    }
}

/** The arrow and the name of the screen that Back opens. */
@Composable
internal fun TvBackRow(label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    var focused by remember { mutableStateOf(false) }
    Row(
        modifier = modifier
            .offset(x = (-12).dp)
            .tvFocusRing(focused, 16.dp)
            .clip(CircleShape)
            .background(if (focused) TvPearl else TvBg.copy(alpha = 0f))
            .tvClickable(onFocusChange = { focused = it }, onClick = onClick)
            .height(32.dp)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TvGlyphIcon(glyph = TvGlyph.Back, tint = if (focused) TvPearlInk else TvInk, size = 17.dp)
        Text(
            text = label,
            color = if (focused) TvPearlInk else TvInk,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 420.dp),
        )
    }
}

/** The score in amber, then the facts. [score] is IMDb's. */
@Composable
internal fun TvFactsLine(score: String, facts: List<String>) {
    if (score.isBlank() && facts.isEmpty()) return
    Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        if (score.isNotBlank()) {
            Text("★ IMDb $score", color = TvWarn, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1)
        }
        Text(
            text = facts.joinToString("   ·   "),
            color = TvInk,
            fontSize = 15.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Where the title is: saved here, shared, or in the library. */
@Composable
internal fun TvAvailabilityLine(labels: List<String>) {
    if (labels.isEmpty()) return
    Row(horizontalArrangement = Arrangement.spacedBy(18.dp), verticalAlignment = Alignment.CenterVertically) {
        labels.forEach { label ->
            Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
                val dot = if (label.startsWith("Saved")) TvAccent else TvBrand
                Box(Modifier.size(7.dp).background(dot, CircleShape))
                Text(label, color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1)
            }
        }
    }
}

/** The two sections of a detail page. Each section shows itself whole when the focus enters it. */
@Stable
internal class TvDetailPage(val list: LazyListState, val focus: TvBrowseFocus, private val scope: CoroutineScope) {
    internal var topHeight = 0

    /** Focuses the row that the person left, else the main action. */
    fun land(main: FocusRequester) {
        if (!focus.land()) runCatching { main.requestFocus() }
    }

    /** From the second section back to the main action. */
    fun returnTo(main: FocusRequester) {
        scope.launch {
            list.animateScrollToItem(0)
            runCatching { main.requestFocus() }
        }
    }

    fun showTop() = show(0, 0)

    /** The end of the first section, for its episodes: the same place as [showTop] unless it is taller than the TV. */
    fun showTopEnd() = show(0, (topHeight - list.layoutInfo.viewportSize.height).coerceAtLeast(0))

    fun showMore() = show(1, 0)

    private fun show(index: Int, offset: Int) {
        scope.launch { list.animateScrollToItem(index, offset) }
    }
}

@Composable
internal fun rememberTvDetailPage(): TvDetailPage {
    val list = rememberLazyListState()
    val focus = rememberTvBrowseFocus()
    val scope = rememberCoroutineScope()
    return remember(list, focus, scope) { TvDetailPage(list, focus, scope) }
}

@OptIn(ExperimentalFoundationApi::class)
private object StayInPlace : BringIntoViewSpec {
    override fun calculateScrollDistance(offset: Float, size: Float, containerSize: Float): Float = 0f
}

/**
 * A detail page over its art: [top] fills the first screen, and [more], if there is any, the next one. [top] calls
 * [TvDetailPage.showTop] and [TvDetailPage.showTopEnd] as the focus moves in it.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun TvDetailScaffold(
    page: TvDetailPage,
    art: @Composable () -> Unit,
    top: @Composable ColumnScope.() -> Unit,
    more: (@Composable ColumnScope.() -> Unit)?,
) {
    val rowScroll = LocalBringIntoViewSpec.current
    val onMore by remember(page) { derivedStateOf { page.list.firstVisibleItemIndex > 0 } }
    val shade by animateFloatAsState(if (onMore) 0.72f else 0f, label = "tvDetailShade")
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val screen = maxHeight
        art()
        Box(Modifier.fillMaxSize().drawBehind { drawRect(TvBg, alpha = shade) })
        CompositionLocalProvider(LocalBringIntoViewSpec provides StayInPlace) {
            LazyColumn(state = page.list, modifier = Modifier.fillMaxSize()) {
                item(key = "top") {
                    CompositionLocalProvider(LocalBringIntoViewSpec provides rowScroll) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .onSizeChanged { page.topHeight = it.height }
                                .heightIn(min = screen)
                                .padding(top = 26.dp, bottom = 26.dp),
                            verticalArrangement = Arrangement.SpaceBetween,
                            content = top,
                        )
                    }
                }
                if (more != null) {
                    item(key = "more") {
                        CompositionLocalProvider(LocalBringIntoViewSpec provides rowScroll) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = screen)
                                    .onFocusChanged { if (it.hasFocus) page.showMore() }
                                    .padding(top = 36.dp, bottom = 26.dp),
                                verticalArrangement = Arrangement.spacedBy(14.dp),
                                content = more,
                            )
                        }
                    }
                }
            }
        }
    }
}

/** The first screen of a movie or video: its facts, one main action, and what there is below. */
@Composable
internal fun ColumnScope.TvMovieTop(
    page: TvDetailPage,
    backLabel: String,
    onBack: () -> Unit,
    eyebrow: String,
    title: String,
    score: String,
    facts: List<String>,
    description: String,
    director: List<String>,
    cast: List<String>,
    availability: List<String>,
    moreLabel: String,
    actions: @Composable RowScope.() -> Unit,
    status: @Composable () -> Unit = {},
) {
    TvBackRow(
        label = backLabel,
        onClick = onBack,
        modifier = Modifier
            .padding(horizontal = TvPageInset)
            .then(page.focus.controls())
            .onFocusChanged { if (it.hasFocus) page.showTop() },
    )
    Column(
        modifier = Modifier
            .padding(horizontal = TvPageInset)
            .then(page.focus.controls())
            .onFocusChanged { if (it.hasFocus) page.showTop() },
        verticalArrangement = Arrangement.spacedBy(11.dp),
    ) {
        Text(eyebrow, color = TvBrandHover, fontSize = 13.sp, fontWeight = FontWeight.Bold, maxLines = 1)
        Text(
            text = title,
            color = TvWhite,
            fontSize = 46.sp,
            lineHeight = 50.sp,
            letterSpacing = (-0.8).sp,
            fontWeight = FontWeight.ExtraBold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = CopyWidth),
        )
        TvFactsLine(score, facts)
        if (description.isNotBlank()) {
            Text(
                text = description,
                color = TvInk,
                fontSize = 16.sp,
                lineHeight = 23.sp,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = CopyWidth),
            )
        }
        if (director.isNotEmpty()) TvCreditText("Directed by", director.take(2).joinToString(", "), maxLines = 1)
        if (cast.isNotEmpty()) TvCreditText("Starring", cast.take(3).joinToString(", "), maxLines = 1)
        Row(
            modifier = Modifier.padding(top = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(13.dp),
            verticalAlignment = Alignment.CenterVertically,
            content = actions,
        )
        TvAvailabilityLine(availability)
        status()
        if (moreLabel.isNotEmpty()) {
            Text("⌄   $moreLabel", color = TvBrandHover, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
        }
    }
}

/** The episode that a show page describes. Blank parts are left out. */
internal data class TvStageEpisode(
    val code: String = "",
    val title: String = "",
    val score: String = "",
    val date: String = "",
    val overview: String = "",
)

/** The first screen of a show: its facts, one episode with the main action, then [episodes] with the season tabs. */
@Composable
internal fun ColumnScope.TvShowTop(
    page: TvDetailPage,
    backLabel: String,
    onBack: () -> Unit,
    title: String,
    score: String,
    facts: List<String>,
    stage: TvStageEpisode,
    availability: List<String>,
    actions: @Composable RowScope.() -> Unit,
    status: @Composable () -> Unit = {},
    episodes: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier = Modifier
            .padding(horizontal = TvPageInset)
            .then(page.focus.controls())
            .onFocusChanged { if (it.hasFocus) page.showTop() },
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TvBackRow(backLabel, onBack)
        Text(
            text = title,
            color = TvWhite,
            fontSize = 38.sp,
            lineHeight = 42.sp,
            letterSpacing = (-0.6).sp,
            fontWeight = FontWeight.ExtraBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        TvFactsLine(score, facts)
        Row(
            modifier = Modifier.padding(top = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (stage.code.isNotEmpty()) {
                Text(stage.code, color = TvWhite, fontSize = 21.sp, fontWeight = FontWeight.Bold, maxLines = 1)
            }
            Text(
                text = stage.title,
                color = TvWhite,
                fontSize = 21.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (stage.score.isNotEmpty()) {
                Text("★ ${stage.score}", color = TvWarn, fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 1)
            }
            if (stage.date.isNotEmpty()) Text(stage.date, color = TvInk, fontSize = 14.sp, maxLines = 1)
        }
        // Two lines always: the seasons and episodes below stay where they are as the episode changes.
        Text(
            text = stage.overview,
            color = TvInk,
            fontSize = 15.sp,
            lineHeight = 21.sp,
            minLines = 2,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = CopyWidth),
        )
        Row(
            modifier = Modifier.padding(top = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(13.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            actions()
            TvAvailabilityLine(availability)
        }
        status()
    }
    Column(
        modifier = Modifier.padding(top = 14.dp).onFocusChanged { if (it.hasFocus) page.showTopEnd() },
        verticalArrangement = Arrangement.spacedBy(12.dp),
        content = episodes,
    )
}

internal fun tvSeasonLabel(season: Int): String = if (season == 0) "Specials" else "Season $season"

/** The seasons, chosen by moving over them, and the number of episodes. Coming in lands on the chosen season. */
@Composable
internal fun TvSeasonTabs(
    seasons: List<Int>,
    selected: Int,
    episodeCount: Int,
    modifier: Modifier = Modifier,
    onSelect: (Int) -> Unit,
) {
    val chosen = remember { FocusRequester() }
    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = TvPageInset),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .focusProperties { onEnter = { runCatching { chosen.requestFocus() } } }
                .focusGroup()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(28.dp),
        ) {
            if (seasons.size < 2) {
                Text(
                    text = seasons.firstOrNull()?.let(::tvSeasonLabel) ?: "Episodes",
                    color = TvWhite,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold,
                )
            } else {
                seasons.forEach { season ->
                    key(season) {
                        TvSeasonTab(
                            label = tvSeasonLabel(season),
                            selected = season == selected,
                            modifier = if (season == selected) Modifier.focusRequester(chosen) else Modifier,
                            onSelect = { onSelect(season) },
                        )
                    }
                }
            }
        }
        Text(
            text = if (episodeCount == 1) "1 episode" else "$episodeCount episodes",
            color = TvDim,
            fontSize = 14.sp,
            maxLines = 1,
        )
    }
}

@Composable
private fun TvSeasonTab(label: String, selected: Boolean, modifier: Modifier, onSelect: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = modifier
            .width(IntrinsicSize.Max)
            .clip(RoundedCornerShape(6.dp))
            .background(TvWhite.copy(alpha = if (focused) 0.14f else 0f))
            .tvClickable(onFocused = onSelect, onFocusChange = { focused = it }, onClick = onSelect)
            .padding(horizontal = 4.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            text = label,
            color = if (selected) TvWhite else TvDim,
            fontSize = 15.sp,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1,
            modifier = Modifier.padding(top = 3.dp),
        )
        Box(Modifier.fillMaxWidth().height(3.dp).background(if (selected) TvBrand else TvBg.copy(alpha = 0f), CircleShape))
    }
}

/**
 * A row of cards that keep their width, such as the episodes of one season. The row opens two cards before [landing],
 * and the focus enters on the card that it left, or on [landing]. Every card must use the modifier it gets. Another
 * [group] is another row.
 */
@Composable
internal fun <T> TvWideRow(
    group: Any,
    cards: List<T>,
    keyOf: (T) -> String,
    modifier: Modifier = Modifier,
    landing: String? = null,
    card: @Composable (item: T, modifier: Modifier) -> Unit,
) = key(group) {
    val first = remember { cards.indexOfFirst { keyOf(it) == landing }.coerceAtLeast(0) }
    val list = rememberLazyListState(initialFirstVisibleItemIndex = (first - 2).coerceAtLeast(0))
    var last by rememberSaveable { mutableStateOf<String?>(null) }
    val requester = remember { FocusRequester() }
    val target = last?.takeIf { kept -> cards.any { keyOf(it) == kept } } ?: landing
    LazyRow(
        state = list,
        modifier = modifier
            .fillMaxWidth()
            .focusProperties { onEnter = { runCatching { requester.requestFocus() } } }
            .focusGroup(),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        contentPadding = PaddingValues(horizontal = TvPageInset, vertical = TvRingRoom),
    ) {
        items(cards, key = keyOf) { item ->
            val id = keyOf(item)
            card(
                item,
                Modifier
                    .then(if (id == target) Modifier.focusRequester(requester) else Modifier)
                    .onFocusChanged { if (it.hasFocus) last = id },
            )
        }
    }
}

/** A wide still with the episode's title and facts below. [badge] stands in for a missing still. */
@Composable
internal fun TvEpisodeBackdropCard(
    badge: String,
    title: String,
    subtitle: String,
    imageUrl: String,
    seed: Long,
    mark: TvEpisodeMark?,
    onFocused: () -> Unit,
    onLongClick: () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = modifier
            .width(EpisodeWidth)
            .videoReturnCard()
            .tvClickable(
                onFocused = onFocused,
                onFocusChange = { focused = it },
                onLongClick = onLongClick,
                onClick = onClick,
            ),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(EpisodeWidth * 9f / 16f)
                .tvFocusRing(focused)
                .clip(RoundedCornerShape(TvCardRadius)),
        ) {
            TvPosterImage(
                url = imageUrl,
                fallbackTitle = title,
                monogram = badge,
                seed = seed,
                maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                modifier = Modifier.fillMaxSize(),
            )
            if (mark != null) {
                Text(
                    text = mark.label,
                    color = TvWhite,
                    fontSize = 12.sp,
                    lineHeight = 14.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier
                        .padding(7.dp)
                        .background(TvBg.copy(alpha = 0.84f), CircleShape)
                        .padding(horizontal = 9.dp, vertical = 3.dp),
                )
                if (mark.progress > 0f) {
                    Box(
                        Modifier
                            .align(Alignment.BottomStart)
                            .padding(7.dp)
                            .fillMaxWidth()
                            .height(4.dp)
                            .background(TvWhite.copy(alpha = 0.35f), CircleShape),
                    ) {
                        Box(
                            Modifier
                                .fillMaxWidth(mark.progress.coerceIn(0.03f, 1f))
                                .height(4.dp)
                                .background(TvBrand, CircleShape),
                        )
                    }
                }
            }
        }
        Text(
            text = title,
            color = if (focused) TvWhite else TvInk.copy(alpha = 0.86f),
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(top = 5.dp),
        )
        Text(subtitle, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
internal fun TvCreditText(label: String, value: String, maxLines: Int = 3) {
    Text(
        text = buildAnnotatedString {
            withStyle(SpanStyle(color = TvDim)) { append("$label   ") }
            withStyle(SpanStyle(color = TvInk, fontWeight = FontWeight.SemiBold)) { append(value) }
        },
        fontSize = 14.sp,
        lineHeight = 21.sp,
        maxLines = maxLines,
        overflow = TextOverflow.Ellipsis,
    )
}

/** The people, awards and countries, under a line that lights up when the focus is here. */
@Composable
internal fun TvCastStrip(credits: Pair<List<TvCredit>, List<TvCredit>>) {
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = TvPageInset)
            // Nothing to press here, but a long page only scrolls to what can hold the focus.
            .onFocusChanged { focused = it.isFocused }
            .focusable(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.fillMaxWidth().height(if (focused) 2.dp else 1.dp).background(if (focused) TvBrandRing else TvLine))
        Row(horizontalArrangement = Arrangement.spacedBy(32.dp)) {
            listOf(credits.first, credits.second).forEach { column ->
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    column.forEach { TvCreditText(it.label, it.value) }
                }
            }
        }
    }
}
