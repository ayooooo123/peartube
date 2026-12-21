package com.peartube.player.tv

import android.view.KeyEvent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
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

    fun minimize() {
        minimized = true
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

/** The app supplies metadata, chapter-aware timeline and policy-specific actions. */
@Composable
fun TvPlaybackHUD(
    title: String,
    subtitle: String,
    wallClock: String,
    endsAt: String?,
    badge: String,
    scrim: Brush,
    onChapters: (() -> Unit)?,
    timeline: @Composable () -> Unit,
    transport: @Composable () -> Unit,
    options: @Composable () -> Unit,
) {
    val muted = Color.White.copy(alpha = 0.78f)
    Column(
        Modifier.fillMaxSize().background(scrim).padding(horizontal = 32.dp, vertical = 24.dp),
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(title, color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (subtitle.isNotEmpty()) {
                    Text(subtitle, color = muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            Column(horizontalAlignment = Alignment.End) {
                Text(wallClock, color = Color.White, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                if (endsAt != null) Text(endsAt, color = muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            }
            Text(badge, color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.SemiBold,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 212.dp).clip(CircleShape).background(Color(0xCC11141C))
                    .padding(horizontal = 12.dp, vertical = 5.dp))
        }
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            timeline()
            BoxWithConstraints(Modifier.fillMaxWidth().onPreviewKeyEvent { event ->
                val key = event.nativeKeyEvent
                if (onChapters == null || key.action != KeyEvent.ACTION_DOWN || key.keyCode != KeyEvent.KEYCODE_DPAD_DOWN) {
                    false
                } else {
                    onChapters()
                    true
                }
            }) {
                // One scroll range also keeps the last action reachable with large text.
                Row(Modifier.horizontalScroll(rememberScrollState()).widthIn(min = maxWidth),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    transport()
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Spacer(Modifier.width(4.dp))
                        options()
                    }
                }
            }
        }
    }
}

@Composable
fun TvTransport(
    playing: Boolean,
    onToggle: () -> Unit,
    onSkip: (Long) -> Unit,
    onMinimize: () -> Unit,
    onStop: () -> Unit,
    onNext: (() -> Unit)?,
    canMinimize: Boolean,
    playModifier: Modifier = Modifier,
    onInteraction: () -> Unit = {},
) {
    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (canMinimize) {
            TransportButton(if (playing) "Pause" else "Play", onInteraction,
                modifier = playModifier.widthIn(min = 80.dp), onClick = onToggle)
            TransportButton("-10s", onInteraction, description = "Skip back 10 seconds") { onSkip(-10_000L) }
            TransportButton("+10s", onInteraction, description = "Skip forward 10 seconds") { onSkip(10_000L) }
            TransportButton("Minimize", onInteraction, description = "Minimize player", onClick = onMinimize)
        }
        TransportButton("Stop", onInteraction, modifier = if (canMinimize) Modifier else playModifier,
            tint = Color(0xFFFF7D7D), onClick = onStop)
        if (onNext != null) TransportButton("Next", onInteraction, tint = Color(0xFF45D08A), onClick = onNext)
    }
}

@Composable
private fun TransportButton(
    label: String,
    onInteraction: () -> Unit,
    modifier: Modifier = Modifier,
    description: String = label,
    tint: Color = Color.White,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    Button(
        onClick = {
            onInteraction()
            onClick()
        },
        modifier = modifier
            .onFocusChanged {
                focused = it.isFocused
                if (focused) onInteraction()
            }
            .semantics { contentDescription = description },
        shape = CircleShape,
        colors = ButtonDefaults.buttonColors(
            containerColor = if (focused) Color(0xFFEAE6DD) else Color.Black.copy(alpha = 0.72f),
            contentColor = if (focused) Color(0xFF0B0C10) else tint,
        ),
        border = if (focused) BorderStroke(2.dp, Color.White) else BorderStroke(1.dp, Color.White.copy(alpha = 0.32f)),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Text(label, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}
