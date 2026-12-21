package com.peartube.player.tv

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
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

    companion object {
        @Composable
        fun start(sessionId: Long): TvPlayer = remember(sessionId) { TvPlayer() }
    }
}

@Composable
fun TvTransport(
    playing: Boolean,
    onToggle: () -> Unit,
    onSkip: (Long) -> Unit,
    onMinimize: () -> Unit,
    playModifier: Modifier = Modifier,
    onInteraction: () -> Unit = {},
) {
    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TransportButton(
            label = if (playing) "Pause" else "Play",
            onInteraction = onInteraction,
            modifier = playModifier.widthIn(min = 80.dp),
            onClick = onToggle,
        )
        TransportButton("-10s", onInteraction, description = "Skip back 10 seconds") { onSkip(-10_000L) }
        TransportButton("+10s", onInteraction, description = "Skip forward 10 seconds") { onSkip(10_000L) }
        TransportButton("Minimize", onInteraction, description = "Minimize player", onClick = onMinimize)
    }
}

@Composable
private fun TransportButton(
    label: String,
    onInteraction: () -> Unit,
    modifier: Modifier = Modifier,
    description: String = label,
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
            contentColor = if (focused) Color(0xFF0B0C10) else Color.White,
        ),
        border = if (focused) BorderStroke(2.dp, Color.White) else BorderStroke(1.dp, Color.White.copy(alpha = 0.32f)),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Text(label, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}
