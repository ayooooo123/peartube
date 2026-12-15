package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.VideoSubtitleTrack
import com.peartube.app.player.CaptionCues
import com.peartube.app.player.CaptionFetch
import com.peartube.app.player.captionRetryDelayMs
import com.peartube.app.player.fetchCaptions
import kotlinx.coroutines.delay

/**
 * Timed captions of an external video (YouTube first), drawn by the app over the picture: the
 * stream itself carries none. Off until the viewer picks a track. A rate limit, a privacy mode or
 * a missing track only sets [note]; playback never waits for captions.
 */
@Stable
class ExternalCaptionsState(private val choice: () -> String?, private val choose: (String?) -> Unit) {
    var tracks by mutableStateOf<List<VideoSubtitleTrack>>(emptyList())
        internal set
    var cues by mutableStateOf<CaptionCues?>(null)
        private set
    var note by mutableStateOf<String?>(null)
        private set
    private val loaded = HashMap<String, CaptionCues>()

    /** The chosen track. The choice is kept by language and kind, so a refreshed watch reply keeps it. */
    val selected: VideoSubtitleTrack? get() = choice()?.let { key -> tracks.firstOrNull { keyOf(it) == key } }

    fun select(track: VideoSubtitleTrack?) = choose(track?.let(::keyOf))

    /** Loads [selected] until it shows, is refused or is missing; after HTTP 429 it waits and asks again. */
    suspend fun load(fetch: suspend (String) -> CaptionFetch = ::fetchCaptions) {
        cues = null
        note = null
        val track = selected ?: return
        loaded[track.url]?.let { cues = it; return }
        var attempt = 0
        while (true) {
            when (val answer = fetch(track.url)) {
                is CaptionFetch.Loaded -> {
                    loaded[track.url] = answer.cues
                    cues = answer.cues
                    note = null
                    return
                }
                is CaptionFetch.RateLimited -> {
                    val waitMs = captionRetryDelayMs(answer.retryAfter, attempt++, System.currentTimeMillis())
                    note = "YouTube is limiting captions. Trying again in ${(waitMs + 999) / 1000} s."
                    delay(waitMs)
                }
                CaptionFetch.Refused -> {
                    note = "Captions are off in P2P-only mode and with private routing."
                    return
                }
                CaptionFetch.Missing -> {
                    note = "${captionLabel(track)} captions are not available."
                    return
                }
            }
        }
    }

    private fun keyOf(track: VideoSubtitleTrack) = "${track.lang}|${track.auto}"
}

/** The menu name of a caption track; YouTube's own names already say "auto-generated" for most. */
fun captionLabel(track: VideoSubtitleTrack): String {
    val name = track.displayName
    return if (track.auto && !name.contains("auto", ignoreCase = true)) "$name (auto)" else name
}

/** Caption state for one player screen; the choice survives the mini player and a new watch reply. */
@Composable
fun rememberExternalCaptions(tracks: List<VideoSubtitleTrack>): ExternalCaptionsState {
    var choice by rememberSaveable { mutableStateOf<String?>(null) }
    val state = remember { ExternalCaptionsState({ choice }, { choice = it }) }
    state.tracks = tracks
    val selectedUrl = state.selected?.url
    LaunchedEffect(selectedUrl) { state.load() }
    return state
}

/** The caption line for [positionMs] at the bottom of the picture, raised above the controls when they show. */
@Composable
fun BoxScope.ExternalCaptionLine(captions: ExternalCaptionsState, positionMs: Long, raised: Boolean) {
    val text = captions.cues?.textAt(positionMs)
    var noteShown by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(captions.note) {
        noteShown = captions.note
        if (noteShown != null) {
            delay(5_000L)
            noteShown = null
        }
    }
    val line = text ?: noteShown ?: return
    Box(
        Modifier.align(Alignment.BottomCenter)
            .navigationBarsPadding()
            .padding(start = 24.dp, end = 24.dp, bottom = if (raised) 132.dp else 28.dp)
            .widthIn(max = 720.dp),
    ) {
        Column(
            Modifier.clip(RoundedCornerShape(6.dp))
                .background(FloatingDockBg)
                .padding(horizontal = 12.dp, vertical = 6.dp),
        ) {
            Text(
                line,
                color = Ink,
                fontSize = if (text != null) 18.sp else 14.sp,
                fontWeight = if (text != null) FontWeight.Medium else FontWeight.Normal,
                textAlign = TextAlign.Center,
                lineHeight = 24.sp,
            )
        }
    }
}
