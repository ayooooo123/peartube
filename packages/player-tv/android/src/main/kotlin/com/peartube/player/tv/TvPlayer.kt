package com.peartube.player.tv

import android.view.KeyEvent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Stable
class TvPlayer {
    var minimized by mutableStateOf(false)
        private set
    var controlsVisible by mutableStateOf(false)
        private set
    /** The full-screen buttons show the less-used actions in place of the main ones. */
    var moreOpen by mutableStateOf(false)
        private set
    /** Always on one full-screen button: the one last used, else the first. */
    val transportFocus = FocusRequester()

    fun minimize() {
        closeMore()
        minimized = true
    }

    fun openMore() {
        moreOpen = true
    }

    fun closeMore() {
        moreOpen = false
    }

    fun expand() {
        dismissControls()
        minimized = false
    }

    fun showControls() {
        if (minimized) controlsVisible = true
    }

    fun dismissControls() {
        controlsVisible = false
    }

    /** The final Back keeps a healthy session, never a terminal or recovering one. */
    inline fun leaveFullscreen(canMinimize: Boolean, onStop: () -> Unit, prepareCorner: () -> Unit) {
        if (minimized) return
        if (!canMinimize) {
            onStop()
            return
        }
        prepareCorner()
        minimize()
    }

    // D-pad, caption, queue and accelerated seek commands still belong to their current owner.
    inline fun handleMediaButton(
        event: KeyEvent,
        onInteraction: () -> Unit,
        onPlay: () -> Unit,
        onPause: () -> Unit,
        onToggle: () -> Unit,
        onStop: () -> Unit,
    ): Boolean {
        if (event.action != KeyEvent.ACTION_DOWN) return false
        when (event.keyCode) {
            KeyEvent.KEYCODE_MEDIA_STOP -> if (event.repeatCount == 0) onStop()
            KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                if (event.repeatCount == 0) {
                    if (!minimized) onInteraction()
                    when (event.keyCode) {
                        KeyEvent.KEYCODE_MEDIA_PLAY -> onPlay()
                        KeyEvent.KEYCODE_MEDIA_PAUSE -> onPause()
                        else -> onToggle()
                    }
                }
            }
            else -> return false
        }
        return true
    }

    companion object {
        @Composable
        fun start(sessionId: Long): TvPlayer = remember(sessionId) { TvPlayer() }
    }
}

/** One per browse route. Returning from Menu keeps the route; Close removes the launcher. */
class VideoNavigationFocus {
    val launcher = FocusRequester()
    internal var lastCard: FocusRequester? = null
    var visitedNavigation = false
        private set
    var returningFromControls = false
        private set

    fun navigationFocused() { visitedNavigation = true }
    fun openControls() { returningFromControls = true }
    fun cancelReturn() { returningFromControls = false }

    fun returnAfterClose(tab: FocusRequester?, content: FocusRequester) {
        returningFromControls = false
        if (tab?.requestFocus() != true) content.requestFocus()
    }

    fun returnAfterDismiss(content: FocusRequester): Boolean {
        returningFromControls = false
        return lastCard?.requestFocus() == true || content.restoreFocusedChild() || content.requestFocus()
    }
}

val LocalVideoNavigationFocus = staticCompositionLocalOf<VideoNavigationFocus?> { null }

// A shelf and its lazy rows are separate focus groups. Remember the leaf, not just the row.
@Composable
fun Modifier.videoReturnCard(): Modifier {
    val navigation = LocalVideoNavigationFocus.current ?: return this
    val card = remember { FocusRequester() }
    DisposableEffect(navigation, card) {
        onDispose { if (navigation.lastCard === card) navigation.lastCard = null }
    }
    return focusRequester(card).onFocusChanged { if (it.isFocused) navigation.lastCard = card }
}

@Composable
fun TvNowPlayingButton(onClick: () -> Unit, launcher: FocusRequester?, downTarget: FocusRequester?) {
    var focused by remember { mutableStateOf(false) }
    Box(
        Modifier.testTag("tv.nowPlaying")
            .then(if (launcher != null) Modifier.focusRequester(launcher) else Modifier)
            .focusProperties { if (downTarget != null) down = downTarget }
            .onFocusChanged { focused = it.isFocused }
            .clip(CircleShape)
            .background(if (focused) Color.White else Color(0xFF483471))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        Text("Now playing", color = if (focused) Color(0xFF0B0C10) else Color.White,
            fontWeight = FontWeight.Bold, fontSize = 14.sp, maxLines = 1)
    }
}

/** One app action beside Play or under More. A busy action keeps the focus and drops presses. */
class TvPlayerAction(
    val label: String,
    val description: String = label,
    val busy: Boolean = false,
    val key: String = label,
    internal val icon: (DrawScope.(Color) -> Unit)? = null,
    val onClick: () -> Unit,
)

/** The app supplies metadata, chapter-aware timeline and policy-specific actions. */
@Composable
fun TvPlaybackHUD(
    player: TvPlayer,
    title: String,
    wallClock: String,
    endsAt: String?,
    canMinimize: Boolean,
    scrim: Brush,
    onChapters: (() -> Unit)?,
    timeline: @Composable () -> Unit,
    transport: @Composable () -> Unit,
) {
    val muted = Color.White.copy(alpha = 0.78f)
    Column(
        Modifier.fillMaxSize().background(scrim).padding(start = 54.dp, end = 54.dp, top = 28.dp, bottom = 32.dp),
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
            Text(wallClock, color = Color.White, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            if (endsAt != null) Text(endsAt, color = muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(24.dp)) {
                Text(title, color = Color.White, fontSize = 26.sp, fontWeight = FontWeight.Bold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                if (canMinimize && !player.moreOpen) {
                    Text("Back twice to browse", color = muted, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                }
            }
            // One scroll range also keeps the last action reachable with large text.
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) { transport() }
            // Down goes from a button to the seek bar, then to the chapters. Up returns to the same button.
            Column(Modifier.fillMaxWidth().focusProperties { up = player.transportFocus }.onPreviewKeyEvent { event ->
                val key = event.nativeKeyEvent
                if (onChapters == null || key.action != KeyEvent.ACTION_DOWN || key.keyCode != KeyEvent.KEYCODE_DPAD_DOWN) {
                    false
                } else {
                    onChapters()
                    true
                }
            }) { timeline() }
        }
    }
}

/**
 * Play, the app's [main] actions and More. More shows quick skips, Minimize, the app's [extra] actions and Stop in the
 * same row. A session that cannot minimize offers Stop first, with neither playback nor Minimize.
 */
@Composable
fun TvTransport(
    player: TvPlayer,
    playing: Boolean,
    canMinimize: Boolean,
    onToggle: () -> Unit,
    onSkip: (Long) -> Unit,
    onMinimize: () -> Unit,
    onStop: () -> Unit,
    main: List<TvPlayerAction>,
    extra: List<TvPlayerAction>,
    onInteraction: () -> Unit = {},
) {
    val more = player.moreOpen
    val stop = TvPlayerAction("Stop", onClick = onStop)
    val actions = buildList {
        if (more) {
            if (canMinimize) {
                add(TvPlayerAction("-10s", "Skip back 10 seconds") { onSkip(-10_000L) })
                add(TvPlayerAction("+10s", "Skip forward 10 seconds") { onSkip(10_000L) })
                add(TvPlayerAction("Minimize", "Minimize player", onClick = onMinimize))
            }
            addAll(extra)
            add(stop)
            add(TvPlayerAction("Less", "Fewer controls", key = LESS, onClick = player::closeMore))
        } else {
            add(if (canMinimize) TvPlayerAction(
                if (playing) "Pause" else "Play", key = TOGGLE, icon = if (playing) PauseIcon else PlayIcon, onClick = onToggle,
            ) else stop)
            addAll(main)
            add(TvPlayerAction("More", "More controls", key = MORE, icon = MoreIcon, onClick = player::openMore))
        }
    }
    var last by remember { mutableStateOf<String?>(null) }
    // Closing More returns to the More button, whether Less or Back closed it.
    val anchor = actions.firstOrNull { it.key == last }?.key
        ?: if (more || last == null) actions.first().key else MORE
    var shownMore by remember { mutableStateOf(more) }
    LaunchedEffect(more) {
        if (shownMore != more) {
            shownMore = more
            player.transportFocus.requestFocus()
        }
    }
    DisposableEffect(player) { onDispose { player.closeMore() } }
    Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
        actions.forEach { action ->
            key(action.key) {
                TransportButton(
                    action,
                    if (action.key == anchor) Modifier.focusRequester(player.transportFocus) else Modifier,
                    onFocused = {
                        last = action.key
                        onInteraction()
                    },
                    onInteraction = onInteraction,
                )
            }
        }
    }
}

@Composable
private fun TransportButton(action: TvPlayerAction, modifier: Modifier, onFocused: () -> Unit, onInteraction: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val ink = if (focused) Color(0xFF0B0C10) else Color.White.copy(alpha = if (action.busy) 0.6f else 1f)
    Button(
        onClick = {
            onInteraction()
            if (!action.busy) action.onClick()
        },
        // The ring keeps its space when it is off, so focus moves no neighbour.
        modifier = modifier
            .border(3.dp, if (focused) Color(0xFFC2ADFF) else Color.Transparent, CircleShape)
            .padding(5.dp)
            .onFocusChanged {
                focused = it.isFocused
                if (focused) onFocused()
            }
            .semantics { contentDescription = action.description },
        shape = CircleShape,
        colors = ButtonDefaults.buttonColors(
            containerColor = if (focused) Color(0xFFEAE6DD) else Color(0xEB1C2030),
            contentColor = ink,
        ),
        contentPadding = PaddingValues(horizontal = 15.dp, vertical = 8.dp),
    ) {
        action.icon?.let { icon ->
            Canvas(Modifier.size(12.dp)) { icon(ink) }
            Spacer(Modifier.width(9.dp))
        }
        Text(action.label, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}

private const val TOGGLE = "toggle"
private const val MORE = "more"
private const val LESS = "less"

private val PauseIcon: DrawScope.(Color) -> Unit = { ink ->
    val bar = Size(size.width * 0.28f, size.height)
    drawRect(ink, Offset(size.width * 0.1f, 0f), bar)
    drawRect(ink, Offset(size.width * 0.62f, 0f), bar)
}

private val PlayIcon: DrawScope.(Color) -> Unit = { ink ->
    drawPath(Path().apply {
        moveTo(size.width * 0.12f, 0f)
        lineTo(size.width, size.height / 2)
        lineTo(size.width * 0.12f, size.height)
        close()
    }, ink)
}

private val MoreIcon: DrawScope.(Color) -> Unit = { ink ->
    for (step in 0..2) drawCircle(ink, size.width * 0.13f, Offset(size.width * (0.13f + 0.37f * step), size.height / 2))
}
