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
 * dying surface. Returning to a foreground paused stream calls `resumePaused` so surfaces
 * and seeking recover cleanly without unpausing playback, and Activity recreation preserves
 * `userPaused` when the same retained playback session reopens.
 */
internal class TvPlayerLifecycle(
    private val ops: TvNativePlayerOps = RealTvNativePlayerOps,
) {
    var activeHandle: Long = 0L
        private set

    var activeSessionId: Long = 0L
        private set

    var userPaused: Boolean = false
        private set

    var suspendedByStop: Boolean = false
        private set

    var activityStopped: Boolean = false
        private set

    private var retainedPausedSessionId: Long = 0L

    val isPlaybackPausedForStallCheck: Boolean
        get() = userPaused || suspendedByStop || activityStopped

    fun restoreRetainedPausedSession(sessionId: Long) {
        retainedPausedSessionId = sessionId.coerceAtLeast(0L)
    }

    fun pausedSessionIdForRecreation(): Long =
        if (userPaused && activeSessionId != 0L) activeSessionId else retainedPausedSessionId

    /**
     * Binds a newly opened [handle] for [sessionId].
     * Returns `true` if the stream was kept paused because the same paused session reopened
     * after Activity recreation.
     */
    fun onStreamOpened(handle: Long, sessionId: Long = 0L): Boolean {
        val keepPaused = sessionId != 0L && sessionId == retainedPausedSessionId
        retainedPausedSessionId = 0L
        activeHandle = handle
        activeSessionId = sessionId
        userPaused = keepPaused
        suspendedByStop = false
        if (handle == 0L) return keepPaused
        if (activityStopped) {
            ops.pause(handle)
            ops.suspend(handle)
            suspendedByStop = true
        } else if (keepPaused) {
            ops.pause(handle)
        }
        return keepPaused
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

    /**
     * Clears active handle tracking before `NativePlayer.close` drops the handle and its
     * native suspend scope. When [preservePauseForRecreation] is `true`, retains the active
     * paused `sessionId` so reopening the same session after Activity recreation stays paused.
     * Calling this while no handle is active (for example before a recreated Activity opens
     * its retained session) preserves any restored `retainedPausedSessionId` unless
     * [clearRetainedPause] is `true`.
     */
    fun onStreamClosing(
        preservePauseForRecreation: Boolean = false,
        clearRetainedPause: Boolean = false,
    ): Long {
        val hadActive = activeHandle != 0L || activeSessionId != 0L
        retainedPausedSessionId = when {
            clearRetainedPause -> 0L
            preservePauseForRecreation -> pausedSessionIdForRecreation()
            hadActive -> 0L
            else -> retainedPausedSessionId
        }
        activeHandle = 0L
        activeSessionId = 0L
        userPaused = false
        suspendedByStop = false
        return retainedPausedSessionId
    }

    /**
     * Clears tracking during `onDestroy` before `PlayerHost.destroy` and Compose dispose run.
     * Returns the paused session id to keep across Activity recreation (or `0L` if finishing
     * or not paused).
     */
    fun onActivityDestroy(preservePause: Boolean = true): Long {
        retainedPausedSessionId = if (preservePause) {
            pausedSessionIdForRecreation()
        } else {
            0L
        }
        activeHandle = 0L
        activeSessionId = 0L
        userPaused = false
        suspendedByStop = false
        return retainedPausedSessionId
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
