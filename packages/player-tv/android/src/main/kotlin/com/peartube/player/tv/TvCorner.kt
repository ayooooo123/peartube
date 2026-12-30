package com.peartube.player.tv

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.onFocusedBoundsChanged
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.toSize
import kotlin.math.roundToInt

private val panel = Color(0xFF11141C)
private val lavender = Color(0xFFC2ADFF)
private val shell = RoundedCornerShape(13.dp)

@OptIn(ExperimentalFoundationApi::class, ExperimentalComposeUiApi::class)
@Composable
fun TvPlayer.MiniPlayer(
    title: String,
    playing: Boolean,
    buffering: Boolean,
    positionMs: Long,
    durationMs: Long,
    onToggle: () -> Unit,
    onClose: () -> Unit,
    onBounds: (left: Int, top: Int, width: Int, height: Int, radiusPx: Float) -> Unit,
    obscured: Boolean = false,
    videoCovered: Boolean = false,
    browser: @Composable () -> Unit,
) {
    val visible = minimized && !obscured
    val active = visible && controlsVisible
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val radius = with(LocalDensity.current) { 9.dp.toPx() }
    var origin by remember { mutableStateOf(Offset.Zero) }
    var focus by remember(this, visible) { mutableStateOf(Rect.Zero) }
    var safe by remember { mutableStateOf(Rect.Zero) }
    var card by remember { mutableStateOf(IntSize.Zero) }
    var previous by remember(this, visible, rtl) { mutableStateOf(Alignment.BottomEnd) }
    val clearance = with(LocalDensity.current) { 10.dp.toPx() }
    val corner = when {
        !visible -> null
        active -> previous
        else -> chooseCorner(safe, card, focus.inflate(clearance), rtl, previous)
    }
    if (corner != null && corner != previous) SideEffect { previous = corner }
    var aperture by remember(this, corner != null, radius) { mutableStateOf<Rect?>(null) }
    val browse = remember { FocusRequester() }
    val actions = remember { List(3) { FocusRequester() } }
    var selected by remember { mutableIntStateOf(0) }
    var returning by remember(this) { mutableStateOf(false) }

    // Keep the browser in one composition slot, even while a modal covers the surface.
    Box(
        Modifier.fillMaxSize()
            .onGloballyPositioned { origin = it.positionInWindow() }
            .graphicsLayer {
                compositingStrategy = if (corner != null) CompositingStrategy.Offscreen else CompositingStrategy.Auto
            }
            .drawWithContent {
                drawContent()
                aperture?.let { video ->
                    drawRoundRect(
                        color = if (videoCovered) Color.Black else Color.Transparent,
                        topLeft = video.topLeft - origin,
                        size = video.size,
                        cornerRadius = CornerRadius(radius),
                        blendMode = if (videoCovered) BlendMode.SrcOver else BlendMode.Clear,
                    )
                }
            }
            .background(Color(0xFF06070A))
            .onPreviewKeyEvent { event ->
                if (!active) return@onPreviewKeyEvent false
                val key = event.nativeKeyEvent
                when (key.keyCode) {
                    KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                        if (key.action == KeyEvent.ACTION_DOWN) {
                            val step = if ((key.keyCode == KeyEvent.KEYCODE_DPAD_RIGHT) != rtl) 1 else -1
                            actions.getOrNull(selected + step)?.requestFocus()
                        }
                        true
                    }
                    KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> true
                    KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_ESCAPE, KeyEvent.KEYCODE_MENU -> {
                        if (key.action == KeyEvent.ACTION_UP && !key.isCanceled) dismissControls()
                        true
                    }
                    else -> false
                }
            },
    ) {
        Box(
            Modifier.fillMaxSize()
                .onFocusedBoundsChanged { item ->
                    if (visible && !controlsVisible && item != null && item.isAttached) {
                        focus = item.boundsInWindow()
                    }
                }
                .semantics { if (active) hideFromAccessibility() }
                .focusRequester(browse)
                .focusProperties { onEnter = { if (active) cancelFocusChange() } }
                .focusGroup(),
        ) { browser() }

        BackHandler(enabled = active) { dismissControls() }
        if (visible) {
            BoxWithConstraints(Modifier.fillMaxSize().safeDrawingPadding()) {
                val width = (maxWidth * 0.26f).coerceAtLeast(252.dp)
                    .coerceAtMost(maxWidth * 0.44f).coerceAtMost(maxHeight * 0.84f)
                val showLabels = with(LocalDensity.current) { width >= 78.dp + 120.sp.toDp() }
                Box(
                    // An upper corner starts below the top bar, so it never covers the way back to the video.
                    Modifier.fillMaxSize().padding(horizontal = maxWidth * 0.05f)
                        .padding(top = (maxHeight * 0.16f).coerceAtLeast(72.dp), bottom = maxHeight * 0.05f)
                        .onGloballyPositioned { safe = it.boundsInWindow() },
                ) {
                    if (corner != null) Column(
                        Modifier.align(corner).width(width).testTag("tv.mini"),
                        verticalArrangement = Arrangement.spacedBy(7.dp),
                    ) {
                        val atTop = corner == Alignment.TopStart || corner == Alignment.TopEnd
                        @Composable fun Controls() {
                            MiniActions(playing, showLabels, actions, { selected = it }, { expand() }, onToggle, onClose)
                            // BoxWithConstraints subcomposes during measure. Wait for actual targets.
                            LaunchedEffect(actions) {
                                if (!returning) {
                                    browse.saveFocusedChild()
                                    returning = true
                                }
                                actions.first().requestFocus()
                            }
                        }
                        if (active && !atTop) Controls()
                        Column(
                            Modifier.fillMaxWidth().onSizeChanged { card = it }
                                .shadow(13.dp, shell).background(panel).padding(4.dp),
                        ) {
                            Spacer(
                                Modifier.fillMaxWidth().aspectRatio(16f / 9f).onGloballyPositioned {
                                    // PlayerHost takes window pixels; drawing above uses stage-local pixels.
                                    val bounds = Rect(it.positionInWindow(), it.size.toSize())
                                    if (!bounds.isEmpty && bounds != aperture) {
                                        aperture = bounds
                                        onBounds(
                                            bounds.left.roundToInt(), bounds.top.roundToInt(),
                                            it.size.width, it.size.height, radius,
                                        )
                                    }
                                },
                            )
                            Caption(title, playing, buffering, positionMs, durationMs)
                        }
                        if (active && atTop) Controls()
                    }
                }
            }
        }
    }

    LaunchedEffect(this, controlsVisible, obscured) {
        when {
            obscured -> {
                returning = false
                if (controlsVisible) dismissControls()
            }
            !active && returning && minimized -> {
                returning = false
                if (!browse.restoreFocusedChild()) browse.requestFocus()
            }
        }
    }
}

// Stay on the same side while moving along a shelf. Reset only after leaving the lower row.
private fun chooseCorner(safe: Rect, card: IntSize, focus: Rect, rtl: Boolean, previous: Alignment): Alignment? {
    val bottom = safe.bottom - card.height
    if (safe.isEmpty || card == IntSize.Zero || focus.bottom <= bottom) return Alignment.BottomEnd
    fun free(corner: Alignment): Boolean {
        val trailing = corner == Alignment.BottomEnd || corner == Alignment.TopEnd
        val x = if (trailing != rtl) safe.right - card.width else safe.left
        val y = if (corner == Alignment.BottomEnd || corner == Alignment.BottomStart) bottom else safe.top
        return !focus.overlaps(Rect(Offset(x, y), card.toSize()))
    }
    return when {
        free(previous) -> previous
        free(Alignment.BottomEnd) -> Alignment.BottomEnd
        free(Alignment.BottomStart) -> Alignment.BottomStart
        free(Alignment.TopEnd) -> Alignment.TopEnd
        free(Alignment.TopStart) -> Alignment.TopStart
        else -> null // A full-screen target gets the whole browser, not a hole through its controls.
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Caption(title: String, playing: Boolean, buffering: Boolean, positionMs: Long, durationMs: Long) {
    val elapsed = positionMs.coerceAtLeast(0).let { if (durationMs > 0) it.coerceAtMost(durationMs) else it }
    val time = remember(elapsed / 1000, durationMs / 1000, durationMs > 0) {
        if (durationMs > 0) "${clock(elapsed)} / ${clock(durationMs)}" else clock(elapsed)
    }
    val status = when {
        buffering -> "Buffering"
        playing -> "Playing"
        else -> "Paused"
    }
    Column(Modifier.padding(horizontal = 9.dp, vertical = 5.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        BasicText(
            remember(title) { title.trim().ifEmpty { "Now playing" } },
            style = TextStyle(color = Color.White, fontSize = 17.sp, fontWeight = FontWeight.SemiBold),
            maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            if (buffering) {
                CircularProgressIndicator(
                    Modifier.size(17.dp), color = lavender, strokeWidth = 2.5.dp, trackColor = Color(0xFF414758),
                )
            }
            BasicText(
                status, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = TextStyle(color = lavender, fontWeight = FontWeight.SemiBold),
                autoSize = TextAutoSize.StepBased(10.sp, 14.sp),
            )
            BasicText(
                time, Modifier.weight(1.7f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = TextStyle(
                    color = Color(0xFFE1E4EE), fontFeatureSettings = "tnum", textDirection = TextDirection.Ltr,
                    textAlign = if (LocalLayoutDirection.current == LayoutDirection.Rtl) TextAlign.Left else TextAlign.Right,
                ),
                autoSize = TextAutoSize.StepBased(10.sp, 14.sp),
            )
        }
        Box(Modifier.fillMaxWidth().height(3.dp)) {
            if (durationMs > 0) {
                Box(Modifier.fillMaxSize().clip(shell).background(Color(0xFF414758))) {
                    Spacer(Modifier.fillMaxWidth(elapsed.toFloat() / durationMs).height(3.dp).background(lavender))
                }
            }
        }
    }
}

private fun clock(ms: Long): String {
    val seconds = ms / 1000
    val minutes = seconds / 60
    val prefix = if (minutes >= 60) "${minutes / 60}:${(minutes % 60).toString().padStart(2, '0')}" else "$minutes"
    return "$prefix:${(seconds % 60).toString().padStart(2, '0')}"
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MiniActions(
    playing: Boolean,
    showLabels: Boolean,
    requests: List<FocusRequester>,
    select: (Int) -> Unit,
    expand: () -> Unit,
    toggle: () -> Unit,
    close: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().shadow(9.dp, CircleShape).background(panel).padding(4.dp).focusGroup(),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        @Composable fun Action(index: Int, tag: String, label: String, perform: () -> Unit) {
            var focused by remember { mutableStateOf(false) }
            val ink = if (focused) panel else Color.White
            Row(
                Modifier.weight(1f).height(44.dp).testTag("tv.mini.$tag")
                    .focusRequester(requests[index]).onFocusChanged {
                        focused = it.isFocused
                        if (focused) select(index)
                    }
                    .clip(CircleShape)
                    .background(if (focused) Color.White else Color(0xFF242938))
                    .semantics { contentDescription = label }
                    .clickable(role = Role.Button, onClick = perform),
                horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Canvas(Modifier.size(if (showLabels) 15.dp else 21.dp)) {
                    val s = size.width
                    fun line(x: Float, y: Float, u: Float, v: Float) =
                        drawLine(ink, Offset(x, y) * s, Offset(u, v) * s, s * 0.14f, StrokeCap.Round)
                    when {
                        index == 0 -> {
                            fun corner(x: Float, y: Float) {
                                line(x, y, if (x < 0.5f) 0.35f else 0.65f, y)
                                line(x, y, x, if (y < 0.5f) 0.35f else 0.65f)
                            }
                            corner(0.1f, 0.1f)
                            corner(0.9f, 0.1f)
                            corner(0.1f, 0.9f)
                            corner(0.9f, 0.9f)
                        }
                        index == 2 -> {
                            line(0.15f, 0.15f, 0.85f, 0.85f)
                            line(0.15f, 0.85f, 0.85f, 0.15f)
                        }
                        playing -> {
                            line(0.3f, 0.15f, 0.3f, 0.85f)
                            line(0.7f, 0.15f, 0.7f, 0.85f)
                        }
                        else -> drawPath(Path().apply {
                            moveTo(s * 0.18f, s * 0.06f)
                            lineTo(s * 0.94f, s / 2)
                            lineTo(s * 0.18f, s * 0.94f)
                            this.close()
                        }, ink)
                    }
                }
                if (showLabels) {
                    BasicText(
                        label, Modifier.clearAndSetSemantics { }, maxLines = 1,
                        style = TextStyle(color = ink, fontWeight = FontWeight.Bold),
                        autoSize = TextAutoSize.StepBased(10.sp, 14.sp),
                    )
                }
            }
        }
        Action(0, "expand", "Expand", expand)
        Action(1, "toggle", if (playing) "Pause" else "Play", toggle)
        Action(2, "close", "Close", close)
    }
}
