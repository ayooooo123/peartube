package com.peartube.player.tv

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
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.toOffset
import androidx.compose.ui.unit.toSize
import kotlin.math.roundToInt

private val Radius = 12.dp
private val Pearl = Color(0xFFEAE6DD)
private val Ink = Color(0xFF0B0C10)
private val Progress = Color(0xFF45D08A)

// Use the actual focused widget, not its row. Stay on the clear side until focus leaves
// the bottom band; a wide footer can push the picture up, but never bounce it between sides.
private class Placement {
    var alignment by mutableStateOf(Alignment.BottomEnd)
        private set
    var hole by mutableStateOf(Rect.Zero)
    var browserOrigin by mutableStateOf(Offset.Zero)
    private var focus: Rect? = null
    private var area = Rect.Zero
    private var slot = IntSize.Zero
    private var direction = LayoutDirection.Ltr

    fun focused(bounds: Rect) {
        focus = bounds
        avoidFocus()
    }

    fun layout(bounds: Rect, size: IntSize, layoutDirection: LayoutDirection) {
        if (area == bounds && slot == size && direction == layoutDirection) return
        area = bounds
        slot = size
        direction = layoutDirection
        avoidFocus()
    }

    private fun avoidFocus() {
        val card = focus ?: return
        if (area.isEmpty || slot == IntSize.Zero) return
        val available = IntSize(area.width.roundToInt(), area.height.roundToInt())
        fun clear(corner: Alignment): Boolean {
            val offset = corner.align(slot, available, direction).toOffset()
            return !card.overlaps(Rect(area.topLeft + offset, slot.toSize()))
        }
        alignment = when {
            card.bottom < area.bottom - slot.height -> Alignment.BottomEnd
            clear(alignment) -> alignment
            clear(Alignment.BottomEnd) -> Alignment.BottomEnd
            clear(Alignment.BottomStart) -> Alignment.BottomStart
            clear(Alignment.TopEnd) -> Alignment.TopEnd
            clear(Alignment.TopStart) -> Alignment.TopStart
            else -> alignment
        }
    }
}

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
    browser: @Composable () -> Unit,
) {
    val visible = minimized && !obscured
    val controlling = visible && controlsVisible
    val placement = remember(this) { Placement() }
    val browseFocus = remember { FocusRequester() }
    val expandFocus = remember { FocusRequester() }
    var restore by remember(this) { mutableStateOf(false) }
    val density = LocalDensity.current
    val gap = with(density) { 10.dp.toPx() }
    val radius = with(density) { Radius.toPx() }
    val cutout = if (visible) {
        Modifier.graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
            .drawWithContent {
                drawContent()
                val hole = placement.hole
                if (!hole.isEmpty) {
                    drawRoundRect(
                        Color.Transparent,
                        topLeft = hole.topLeft - placement.browserOrigin,
                        size = hole.size,
                        cornerRadius = CornerRadius(radius, radius),
                        blendMode = BlendMode.Clear,
                    )
                }
            }
    } else Modifier

    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier.fillMaxSize()
                .focusRequester(browseFocus)
                .focusProperties { onEnter = { if (controlling) cancelFocusChange() } }
                .focusGroup()
                .onFocusedBoundsChanged { coords ->
                    if (!controlling && coords != null && coords.isAttached) {
                        placement.focused(coords.boundsInRoot().inflate(gap))
                    }
                }
                .onGloballyPositioned { placement.browserOrigin = it.positionInRoot() }
                .then(cutout)
                .background(Color.Black),
        ) { browser() }

        if (visible) {
            BoxWithConstraints(Modifier.fillMaxSize().safeDrawingPadding()) {
                val direction = LocalLayoutDirection.current
                val width = minOf((maxWidth * 0.31f).coerceAtLeast(204.dp), maxWidth * 0.9f, maxHeight * 0.64f)
                val slot = with(density) { IntSize(width.roundToPx(), (width * 9f / 16f).roundToPx()) }
                Box(
                    Modifier.fillMaxSize()
                        .padding(horizontal = maxWidth * 0.05f, vertical = maxHeight * 0.05f)
                        .onGloballyPositioned {
                            if (!controlling) placement.layout(it.boundsInRoot(), slot, direction)
                        },
                ) {
                    val shape = RoundedCornerShape(Radius)
                    val name = title.ifBlank { "Now playing" }
                    val state = when {
                        buffering -> "Loading"
                        playing -> "Playing"
                        else -> "Paused"
                    }
                    Box(
                        Modifier.align(placement.alignment)
                            .width(width).aspectRatio(16f / 9f)
                            .onGloballyPositioned { coords ->
                                // The clear operation is local to the browser; PlayerHost takes window pixels.
                                placement.hole = Rect(coords.positionInRoot(), coords.size.toSize())
                                val origin = coords.positionInWindow()
                                onBounds(origin.x.roundToInt(), origin.y.roundToInt(), coords.size.width, coords.size.height, radius)
                            }
                            .shadow(12.dp, shape, clip = true)
                            .testTag("tv.mini")
                            .semantics {
                                contentDescription = name
                                stateDescription = state
                            },
                    ) {
                        if (controlling) {
                            Controls(
                                name, playing, buffering, width, expandFocus,
                                onExpand = { expand() }, onToggle = onToggle, onClose = onClose,
                                onBack = { dismissControls() },
                            )
                            // BoxWithConstraints subcomposes at measure time. Request only after
                            // the button has joined this focus tree, including on first mount.
                            LaunchedEffect(this@MiniPlayer) {
                                browseFocus.saveFocusedChild()
                                restore = true
                                expandFocus.requestFocus()
                            }
                        } else if (buffering || !playing) {
                            Row(
                                Modifier.padding(10.dp).background(Ink.copy(alpha = 0.9f), CircleShape)
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                if (buffering) LoadingMark()
                                Text(state, color = Color.White, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                            }
                        }
                        if (durationMs > 0) {
                            val fraction = (positionMs.toDouble() / durationMs).coerceIn(0.0, 1.0).toFloat()
                            Box(
                                Modifier.align(Alignment.BottomCenter).padding(horizontal = 12.dp, vertical = 7.dp)
                                    .fillMaxWidth().height(3.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.68f)),
                            ) {
                                Box(Modifier.fillMaxWidth(fraction).height(3.dp).background(Progress))
                            }
                        }
                    }
                }
            }
        }
    }

    BackHandler(enabled = controlling) { dismissControls() }
    LaunchedEffect(this, controlling, obscured, controlsVisible) {
        if (controlling) return@LaunchedEffect
        if (obscured && controlsVisible) dismissControls()
        if (restore && visible && !browseFocus.restoreFocusedChild()) browseFocus.requestFocus()
        restore = false
    }
}

@Composable
private fun LoadingMark() {
    CircularProgressIndicator(Modifier.size(14.dp), color = Pearl, strokeWidth = 2.dp)
}

private enum class Action(val tag: String) {
    Expand("tv.mini.expand"),
    Toggle("tv.mini.toggle"),
    Close("tv.mini.close");

    fun label(playing: Boolean): String = when (this) {
        Expand -> "Expand"
        Toggle -> if (playing) "Pause" else "Play"
        Close -> "Close"
    }
}

@Composable
private fun TvPlayer.Controls(
    title: String,
    playing: Boolean,
    buffering: Boolean,
    width: Dp,
    expandFocus: FocusRequester,
    onExpand: () -> Unit,
    onToggle: () -> Unit,
    onClose: () -> Unit,
    onBack: () -> Unit,
) {
    var selected by remember { mutableStateOf(Action.Expand) }
    val diameter = (width * 0.18f).coerceAtMost(56.dp)
    Column(
        Modifier.fillMaxSize().background(Ink.copy(alpha = 0.76f))
            .padding(horizontal = 10.dp, vertical = 12.dp)
            .onPreviewKeyEvent {
                if (it.key != Key.Back) return@onPreviewKeyEvent false
                if (it.type == KeyEventType.KeyUp) onBack()
                true
            }
            .focusProperties { onExit = { if (controlsVisible) cancelFocusChange() } }
            .focusGroup(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceEvenly,
    ) {
        Row(
            Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            if (buffering) LoadingMark()
            Text(title, color = Color.White, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(diameter * 0.36f)) {
            Action.entries.forEach { action ->
                val label = action.label(playing)
                val focused = selected == action
                val focus = if (action == Action.Expand) Modifier.focusRequester(expandFocus) else Modifier
                Box(
                    focus.size(diameter).testTag(action.tag)
                        .semantics { contentDescription = label }
                        .onFocusChanged { if (it.isFocused) selected = action }
                        .clip(CircleShape)
                        .background(if (focused) Pearl else Color.Black.copy(alpha = 0.75f))
                        .clickable(role = Role.Button, onClick = when (action) {
                            Action.Expand -> onExpand
                            Action.Toggle -> onToggle
                            Action.Close -> onClose
                        }),
                    contentAlignment = Alignment.Center,
                ) {
                    ActionIcon(action, playing, if (focused) Ink else Color.White)
                }
            }
        }
        Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
            Text(selected.label(playing), color = Pearl, fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 1)
        }
    }
}

@Composable
private fun ActionIcon(action: Action, playing: Boolean, tint: Color) {
    Canvas(Modifier.fillMaxSize(0.42f)) {
        val unit = size.minDimension / 20f
        fun line(x: Float, y: Float, dx: Float, dy: Float) {
            drawLine(tint, Offset(x, y) * unit, Offset(x + dx, y + dy) * unit, 2.5f * unit, StrokeCap.Round)
        }
        when (action) {
            Action.Expand -> {
                for (x in -1..1 step 2) for (y in -1..1 step 2) {
                    line(10f + 8f * x, 10f + 8f * y, -5f * x, 0f)
                    line(10f + 8f * x, 10f + 8f * y, 0f, -5f * y)
                }
            }
            Action.Toggle -> if (playing) {
                line(6f, 3f, 0f, 14f)
                line(14f, 3f, 0f, 14f)
            } else {
                drawPath(Path().apply {
                    moveTo(4f * unit, unit)
                    lineTo(19f * unit, 10f * unit)
                    lineTo(4f * unit, 19f * unit)
                    close()
                }, tint)
            }
            Action.Close -> {
                line(3f, 3f, 14f, 14f)
                line(3f, 17f, 14f, -14f)
            }
        }
    }
}
