package com.peartube.app

import android.media.AudioAttributes
import android.media.MediaPlayer
import com.peartube.shared.runDiscoverQuietly
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

data class PreviewState(
    val activeId: String? = null,
    val loading: Boolean = false,
    val playing: Boolean = false,
    val error: String? = null,
)

/**
 * Wraps Android MediaPlayer for 30-second song previews inside the Music Discover room.
 */
class MusicPreviewPlayer(
    private val onStartingPreview: () -> Unit,
) {
    private val _state = MutableStateFlow(PreviewState())
    val state: StateFlow<PreviewState> = _state.asStateFlow()

    private var player: MediaPlayer? = null

    @Synchronized
    fun toggle(songId: String, previewUrl: String) {
        if (previewUrl.isBlank()) return
        val cur = _state.value
        if (cur.activeId == songId && (cur.playing || cur.loading)) {
            stop()
            return
        }
        stop()
        onStartingPreview()
        _state.value = PreviewState(activeId = songId, loading = true, playing = false)
        try {
            val mp = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                setDataSource(previewUrl)
                setOnPreparedListener { ready ->
                    synchronized(this@MusicPreviewPlayer) {
                        if (player !== ready) {
                            runDiscoverQuietly("preview release") { ready.release() }
                            return@synchronized
                        }
                        try {
                            ready.start()
                            _state.value = PreviewState(activeId = songId, loading = false, playing = true)
                        } catch (e: Exception) {
                            stop()
                            _state.value = PreviewState(error = e.message ?: "Preview failed to play")
                        }
                    }
                }
                setOnCompletionListener {
                    synchronized(this@MusicPreviewPlayer) {
                        if (player === it) {
                            stop()
                        }
                    }
                }
                setOnErrorListener { mpErr, _, _ ->
                    synchronized(this@MusicPreviewPlayer) {
                        if (player === mpErr) {
                            stop()
                            _state.value = PreviewState(error = "Preview unavailable")
                        }
                    }
                    true
                }
                prepareAsync()
            }
            player = mp
        } catch (e: Exception) {
            stop()
            _state.value = PreviewState(error = e.message ?: "Preview failed")
        }
    }

    @Synchronized
    fun stop() {
        val current = player
        player = null
        if (current != null) {
            runDiscoverQuietly("preview stop") {
                current.setOnPreparedListener(null)
                current.setOnCompletionListener(null)
                current.setOnErrorListener(null)
                if (current.isPlaying) current.stop()
            }
            runDiscoverQuietly("preview reset") { current.reset() }
            runDiscoverQuietly("preview release") { current.release() }
        }
        if (_state.value.activeId != null || _state.value.loading || _state.value.playing) {
            _state.value = PreviewState()
        }
    }
}
