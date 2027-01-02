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
    private inline fun callNative(block: () -> Unit) {
        runCatching(block).onFailure { if (it is Error) throw it }
    }

    override fun pause(handle: Long) = callNative { NativePlayer.pause(handle) }
    override fun play(handle: Long) = callNative { NativePlayer.play(handle) }
    override fun suspend(handle: Long) = callNative { NativePlayer.suspend(handle) }
    override fun resume(handle: Long) = callNative { NativePlayer.resume(handle) }
    override fun resumePaused(handle: Long) = callNative { NativePlayer.resumePaused(handle) }
}

/**
 * Process-scoped holder for the active playback session's user-pause state.
 * Lives in memory on [TvModel] so it survives Activity recreation within the same process,
 * clears when the session ends or another session opens, and is never persisted across
 * process death.
 */
internal class TvPlaybackPauseState {
    @Volatile
    private var pausedSessionId: Long? = null

    fun isPaused(sessionId: Long?): Boolean =
        sessionId != null && pausedSessionId == sessionId

    fun setPaused(sessionId: Long?, paused: Boolean) {
        if (sessionId == null) return
        if (paused) {
            pausedSessionId = sessionId
        } else if (pausedSessionId == sessionId) {
            pausedSessionId = null
        }
    }

    fun togglePaused(sessionId: Long?): Boolean {
        if (sessionId == null) return false
        val nextPaused = !isPaused(sessionId)
        setPaused(sessionId, nextPaused)
        return nextPaused
    }

    fun clearSession(sessionId: Long?) {
        if (sessionId != null && pausedSessionId == sessionId) {
            pausedSessionId = null
        }
    }

    fun clearAll() {
        pausedSessionId = null
    }
}

/**
 * Coordinates remote transport commands (`play`, `pause`, `togglePlay`) against both an attached
 * video controller and an in-flight Activity destroy/recreate handoff where [TvModel.activePlayback]
 * is still active on the process model but the recreated Activity has not yet attached its
 * controller and opened its native player handle.
 */
internal object TvRemotePlaybackHandoff {
    fun dispatchTransportAction(
        action: String,
        hasAttachedVideo: Boolean,
        activeVideoSessionId: Long?,
        sessionPause: TvPlaybackPauseState,
        onAttachedPlay: () -> Unit,
        onAttachedPause: () -> Unit,
        onAttachedTogglePlay: () -> Unit,
    ): Boolean {
        if (hasAttachedVideo) {
            when (action) {
                "play" -> onAttachedPlay()
                "pause" -> onAttachedPause()
                "togglePlay" -> onAttachedTogglePlay()
                else -> return false
            }
            return true
        }
        if (activeVideoSessionId == null) return false
        when (action) {
            "play" -> sessionPause.setPaused(activeVideoSessionId, false)
            "pause" -> sessionPause.setPaused(activeVideoSessionId, true)
            "togglePlay" -> sessionPause.togglePaused(activeVideoSessionId)
            else -> return false
        }
        return true
    }
}

/**
 * Process-scoped ordered Cast command dispatcher.
 * Consumes [TvCommand] items from [ReceiverWorkletSession.commands] in strict arrival order
 * outside `ReceiverActivity` so playback-intent commands (`play`, `pause`, `togglePlay`, `stop`)
 * update [TvPlaybackPauseState] / active Cast playback even while `ReceiverActivity` is torn down
 * or recreating, without dropping `play` before `seek` or collapsing consecutive `togglePlay`.
 */
internal object TvCastCommandHandoff {
    fun handleCommand(
        cmd: TvCommand,
        lastHandledSeq: Long,
        onUpdateLastHandledSeq: (Long) -> Unit,
        onHandleCastMusic: (TvCommand) -> Boolean,
        onLoad: (TvCommand) -> Unit,
        hasAttachedCastVideo: Boolean,
        activeCastVideoSessionId: Long?,
        sessionPause: TvPlaybackPauseState,
        onShowHud: () -> Unit,
        onAttachedPlay: () -> Unit,
        onAttachedPause: () -> Unit,
        onAttachedTogglePlay: () -> Unit,
        onAttachedSeek: (Long) -> Unit,
        onAttachedSkip: (Long) -> Unit,
        onAttachedSelectAudio: (Int) -> Unit,
        onAttachedSelectSubtitle: (Int) -> Unit,
        onAttachedStop: () -> Unit,
        onHandoffStop: () -> Unit,
    ): Boolean {
        if (cmd.seq <= lastHandledSeq) return false
        onUpdateLastHandledSeq(cmd.seq)
        if (cmd.action != "load" && onHandleCastMusic(cmd)) {
            return true
        }
        if (cmd.action == "load") {
            onShowHud()
            onLoad(cmd)
            return true
        }
        if (TvRemotePlaybackHandoff.dispatchTransportAction(
                action = cmd.action,
                hasAttachedVideo = hasAttachedCastVideo,
                activeVideoSessionId = activeCastVideoSessionId,
                sessionPause = sessionPause,
                onAttachedPlay = {
                    onShowHud()
                    onAttachedPlay()
                },
                onAttachedPause = {
                    onShowHud()
                    onAttachedPause()
                },
                onAttachedTogglePlay = {
                    onShowHud()
                    onAttachedTogglePlay()
                },
            )
        ) {
            return true
        }
        when (cmd.action) {
            "seek" -> if (hasAttachedCastVideo && cmd.positionMs != null) {
                onShowHud()
                onAttachedSeek(cmd.positionMs.coerceAtLeast(0L))
            }
            "skip" -> if (hasAttachedCastVideo && cmd.deltaMs != null) {
                onShowHud()
                onAttachedSkip(cmd.deltaMs)
            }
            "selectAudio" -> if (hasAttachedCastVideo && cmd.stream != null) {
                onShowHud()
                onAttachedSelectAudio(cmd.stream)
            }
            "selectSubtitle" -> if (hasAttachedCastVideo) {
                onShowHud()
                onAttachedSelectSubtitle(cmd.stream ?: -1)
            }
            "stop" -> {
                if (hasAttachedCastVideo) {
                    onAttachedStop()
                } else if (activeCastVideoSessionId != null) {
                    onHandoffStop()
                }
            }
        }
        return true
    }
}

/**
 * Main-thread coordinator between TV Activity lifecycle (`onStart`/`onStop`/`onDestroy`),
 * user pause/play controls, and `NativePlayer.suspend`/`resume`/`resumePaused`.
 *
 * `peartube-media` scopes suspension per `Player` handle, so closing or destroying a
 * suspended handle simply drops its scope without restarting audio/decoders against a
 * dying surface. Returning to a foreground paused stream calls `resumePaused` so surfaces
 * and seeking recover cleanly without unpausing playback. `userPaused` lives strictly on
 * the live in-process session ([TvPlaybackPauseState]) so Activity recreation in the same
 * process reopens the same session paused, while process death or a new session always
 * starts fresh and never inherits a stale pause.
 */
internal class TvPlayerLifecycle(
    private val ops: TvNativePlayerOps = RealTvNativePlayerOps,
    private val sessionPause: TvPlaybackPauseState = TvPlaybackPauseState(),
) {
    var activeHandle: Long = 0L
        private set

    var activeSessionId: Long? = null
        private set

    var userPaused: Boolean = false
        private set

    var suspendedByStop: Boolean = false
        private set

    var activityStopped: Boolean = false
        private set

    val isPlaybackPausedForStallCheck: Boolean
        get() = userPaused || suspendedByStop || activityStopped

    fun onStreamOpened(handle: Long, sessionId: Long? = null) {
        activeHandle = handle
        suspendedByStop = false
        if (handle == 0L) {
            activeSessionId = null
            userPaused = false
            return
        }
        activeSessionId = sessionId
        val reopenPaused = sessionPause.isPaused(sessionId)
        if (!reopenPaused) {
            sessionPause.clearAll()
        }
        userPaused = reopenPaused
        if (activityStopped) {
            ops.pause(handle)
            ops.suspend(handle)
            suspendedByStop = true
        } else if (userPaused) {
            ops.pause(handle)
        }
    }

    fun isCurrentSessionPaused(): Boolean =
        activeSessionId?.let { sessionPause.isPaused(it) } ?: userPaused

    /**
     * Toggles play/pause from the live in-process session pause state ([TvPlaybackPauseState])
     * rather than a delayed UI snapshot. Returns `true` when the toggle transitions to playing
     * and `false` when it transitions to paused (or when no stream handle is active).
     */
    fun onUserTogglePlayPause(): Boolean {
        if (activeHandle == 0L) return false
        return if (isCurrentSessionPaused()) {
            onUserPlay()
            true
        } else {
            onUserPause()
            false
        }
    }

    fun onUserPause() {
        val h = activeHandle
        if (h == 0L) return
        userPaused = true
        sessionPause.setPaused(activeSessionId, true)
        ops.pause(h)
    }

    fun onUserPlay() {
        val h = activeHandle
        if (h == 0L) return
        userPaused = false
        sessionPause.setPaused(activeSessionId, false)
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
     * native suspend scope. Pass [clearSessionPause] = false when closing the view for
     * Activity recreation while the model's playback session stays active.
     */
    fun onStreamClosing(clearSessionPause: Boolean = true) {
        if (clearSessionPause) {
            sessionPause.clearSession(activeSessionId)
        }
        activeHandle = 0L
        activeSessionId = null
        userPaused = false
        suspendedByStop = false
    }

    /**
     * Clears Activity-scoped handle tracking during `onDestroy` before `PlayerHost.destroy`
     * and Compose dispose run, while keeping the retained in-process session pause intact
     * so a recreated Activity reopens the same session paused.
     */
    fun onActivityDestroy() {
        activeHandle = 0L
        activeSessionId = null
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
