package com.peartube.app.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.peartube.app.player.VolumeLevel
import kotlinx.coroutines.delay

/** How long the volume level stays on screen after the last key. */
private const val VOLUME_HUD_MS = 1_500L

/** The media volume after a volume key the player took instead of the system panel ([VolumeLevel]). */
@Composable
fun VolumeHud(level: VolumeLevel?, modifier: Modifier = Modifier) {
    var visible by remember { mutableStateOf(false) }
    LaunchedEffect(level) {
        if (level == null) return@LaunchedEffect
        visible = true
        delay(VOLUME_HUD_MS)
        visible = false
    }
    AnimatedVisibility(visible && level != null, modifier, enter = fadeIn(tween(90)), exit = fadeOut(tween(220))) {
        val shown = level ?: return@AnimatedVisibility
        val silent = shown.muted || shown.index == 0
        val fraction = if (silent || shown.max <= 0) 0f else (shown.index.toFloat() / shown.max).coerceIn(0f, 1f)
        Row(
            modifier = Modifier
                .semantics { contentDescription = if (silent) "Volume muted" else "Volume ${shown.index} of ${shown.max}" }
                .clip(PillShape)
                .background(FloatingDockBg)
                .border(StrokeHairline, OverVideoEdge, PillShape)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(if (silent) VolumeOffIcon else VolumeUpIcon, contentDescription = null, tint = Ink, modifier = Modifier.size(18.dp))
            Box(Modifier.width(132.dp).height(4.dp).clip(PillShape).background(GlassHighlight)) {
                if (fraction > 0f) Box(Modifier.fillMaxHeight().fillMaxWidth(fraction).background(Brand))
            }
        }
    }
}
