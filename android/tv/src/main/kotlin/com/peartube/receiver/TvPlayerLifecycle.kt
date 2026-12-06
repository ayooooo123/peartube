package com.peartube.receiver

import com.peartube.app.BufferingStallTracker
import com.peartube.app.player.NativePlayer

internal interface TvNativePlayerOps {
    fun pause(handle: Long)
    fun play(handle: Long)
    fun suspend(handle: Long)
    fun resume(handle: Long)
    fun resumePaused(handle: Long)
}

internal object RealTvNativePlayerOps : TvNativePlayerOps {
    override fun pause(handle: Long) {
        runCatching { NativePlayer.pause(handle) }
    }

    override fun play(handle: Long) {
        runCatching { NativePlayer.play(handle) }
    }

    override fun suspend(handle: Long) {
        runCatching { NativePlayer.suspend(handle) }
    }

    override fun resume(handle: Long) {
        runCatching { NativePlayer.resume(handle) }
    }

    override fun resumePaused(handle: Long) {
        runCatching { NativePlayer.resumePaused(handle) }
    }
}

/**
 * Main-thread coordinator between TV Activity lifecycle (`onStart`/`onStop`/`onDestroy`),
 * user pause/play controls, and `NativePlayer.suspend`/`resume`/`resumePaused`.
 *
 * `peartube-media` scopes suspension per `Player` handle, so closing or destroying a
 * suspended handle simply drops its scope without restarting audio/decoders against a
 * dying surface. Meanwhile, returning to a foreground paused stream calls `resumePaused`
 * so surfaces and seeking recover cleanly without unpausing playback.
 */
internal class TvPlayerLifecycle(
    private val ops: TvNativePlayerOps = RealTvNativePlayerOps,
) {
    var activeHandle: Long = 0L
        private set

    var userPaused: Boolean = false
        private set

    var suspendedByStop: Boolean = false
        private set

    var activityStopped: Boolean = false
        private set

    val isPlaybackPausedForStallCheck: Boolean
        get() = userPaused || suspendedByStop || activityStopped

    fun onStreamOpened(handle: Long) {
        activeHandle = handle
        userPaused = false
        suspendedByStop = false
        if (activityStopped && handle != 0L) {
            ops.pause(handle)
            ops.suspend(handle)
            suspendedByStop = true
        }
    }

    fun onUserPause() {
        val h = activeHandle
        if (h == 0L) return
        userPaused = true
        ops.pause(h)
    }

    fun onUserPlay() {
        val h = activeHandle
        if (h == 0L) return
        userPaused = false
        if (activityStopped) {
            // Stay suspended until onActivityStart() brings the Activity and surface back.
            return
        }
        if (suspendedByStop) {
            suspendedByStop = false
            ops.resume(h)
        } else {
            ops.play(h)
        }
    }

    fun onActivityStop() {
        activityStopped = true
        val h = activeHandle
        if (h == 0L) return
        ops.pause(h)
        ops.suspend(h)
        suspendedByStop = true
    }

    fun onActivityStart() {
        activityStopped = false
        val h = activeHandle
        if (h == 0L || !suspendedByStop) return
        suspendedByStop = false
        if (userPaused) {
            ops.resumePaused(h)
        } else {
            ops.resume(h)
        }
    }

    /** Clears tracking before `NativePlayer.close` drops the handle and its suspend scope. */
    fun onStreamClosing() {
        activeHandle = 0L
        userPaused = false
        suspendedByStop = false
    }

    /** Clears tracking during `onDestroy` before `PlayerHost.destroy` and Compose dispose run. */
    fun onActivityDestroy() {
        activeHandle = 0L
        userPaused = false
        suspendedByStop = false
    }

    companion object {
        /**
         * Applies a pending resume seek once container duration is known, and samples
         * [stallTracker] without treating an unissued startup resume seek (`pendingSeekMs`)
         * as an active seek (which previously disabled startup stall recovery on resumed titles).
         */
        fun sampleBufferingStall(
            nowMs: Long,
            pendingSeekMs: Long?,
            durationMs: Long?,
            quickSeekTargetMs: Long?,
            buffering: Boolean,
            positionMs: Long,
            paused: Boolean,
            ended: Boolean,
            canAutoMigrateOnStall: Boolean,
            stallTracker: BufferingStallTracker,
            onConsumePendingSeek: (Long) -> Unit,
        ): String? {
            if (pendingSeekMs != null && durationMs != null) {
                stallTracker.notifySeek(nowMs)
                onConsumePendingSeek(pendingSeekMs)
            }
            if (!canAutoMigrateOnStall) return null
            val isSeeking = quickSeekTargetMs != null
            return stallTracker.onSample(
                nowMs = nowMs,
                buffering = buffering,
                positionMs = positionMs,
                paused = paused,
                seeking = isSeeking,
                ended = ended,
            )
        }
    }
}
