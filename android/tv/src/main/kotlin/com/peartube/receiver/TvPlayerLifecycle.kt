package com.peartube.receiver

import com.peartube.app.BufferingStallTracker
import com.peartube.app.player.NativePlayer
import java.util.concurrent.atomic.AtomicLong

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
 * Monotonically ordered user play/pause intent for one playback session.
 *
 * Comparing [sequence] prevents a stale `savedInstanceState` snapshot captured during
 * `onSaveInstanceState` from overriding a newer remote play/pause command received while
 * the Activity was stopped.
 */
internal data class TvSessionPauseIntent(
    val sessionId: Long,
    val paused: Boolean,
    val sequence: Long,
)

/**
 * Main-thread coordinator between TV Activity lifecycle (`onStart`/`onStop`/`onDestroy`),
 * user pause/play controls, and `NativePlayer.suspend`/`resume`/`resumePaused`.
 *
 * `peartube-media` scopes suspension per `Player` handle, so closing or destroying a
 * suspended handle simply drops its scope without restarting audio/decoders against a
 * dying surface. Returning to a foreground paused stream calls `resumePaused` so surfaces
 * and seeking recover cleanly without unpausing playback, and Activity recreation passes
 * `startPaused` into native `open` before the pipeline spawns so paused sessions never
 * autoplay.
 */
internal class TvPlayerLifecycle(
    private val ops: TvNativePlayerOps = RealTvNativePlayerOps,
    private val onIntentUpdated: (TvSessionPauseIntent?) -> Unit = {},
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

    var latestIntent: TvSessionPauseIntent? = null
        private set

    val isPlaybackPausedForStallCheck: Boolean
        get() = userPaused || suspendedByStop || activityStopped

    private fun publishIntent(intent: TvSessionPauseIntent?) {
        latestIntent = intent
        onIntentUpdated(intent)
    }

    private fun recordIntent(sessionId: Long, paused: Boolean) {
        if (sessionId == 0L) return
        publishIntent(
            TvSessionPauseIntent(
                sessionId = sessionId,
                paused = paused,
                sequence = nextIntentSequence(),
            ),
        )
    }

    fun restoreRetainedIntent(
        savedIntent: TvSessionPauseIntent?,
        appIntent: TvSessionPauseIntent?,
    ) {
        val winner = selectLatestIntent(savedIntent, appIntent)
        if (winner != null) {
            advanceSequencePast(winner.sequence)
        }
        publishIntent(winner)
    }

    fun intentForSaveInstanceState(): TvSessionPauseIntent? = latestIntent

    /**
     * Returns `true` when [sessionId] should be created natively paused before its
     * pipeline thread starts (for example when reopening the same paused session after
     * Activity recreation).
     */
    fun shouldOpenPaused(sessionId: Long): Boolean {
        val intent = latestIntent ?: return false
        return sessionId != 0L && intent.sessionId == sessionId && intent.paused
    }

    /**
     * Binds a newly opened [handle] for [sessionId]. Callers must query [shouldOpenPaused]
     * before creating the native player and pass the resulting [openedPaused] flag so the
     * native pipeline starts paused from birth without autoplaying.
     */
    fun onStreamOpened(
        handle: Long,
        sessionId: Long = 0L,
        openedPaused: Boolean = false,
    ) {
        activeHandle = handle
        activeSessionId = sessionId
        userPaused = openedPaused
        suspendedByStop = false
        if (sessionId != 0L) {
            val current = latestIntent
            if (current == null || current.sessionId != sessionId || current.paused != openedPaused) {
                recordIntent(sessionId, openedPaused)
            }
        } else {
            publishIntent(null)
        }
        if (handle == 0L) return
        if (activityStopped) {
            ops.pause(handle)
            ops.suspend(handle)
            suspendedByStop = true
        }
    }

    fun onUserPause() {
        val h = activeHandle
        if (h == 0L) return
        userPaused = true
        recordIntent(activeSessionId, paused = true)
        ops.pause(h)
    }

    fun onUserPlay() {
        val h = activeHandle
        if (h == 0L) return
        userPaused = false
        recordIntent(activeSessionId, paused = false)
        if (activityStopped) {
            // Stay suspended until onActivityStart() brings the Activity and surface back,
            // while latestIntent already records the newer unpaused intent.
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
     * native suspend scope. When [preserveIntentForRecreation] is `true`, retains
     * [latestIntent] so reopening the same session after Activity recreation honors the
     * latest user play/pause intent.
     */
    fun onStreamClosing(
        preserveIntentForRecreation: Boolean = false,
        clearRetainedIntent: Boolean = false,
    ): TvSessionPauseIntent? {
        val hadActive = activeHandle != 0L || activeSessionId != 0L
        if (clearRetainedIntent || (!preserveIntentForRecreation && hadActive)) {
            publishIntent(null)
        }
        activeHandle = 0L
        activeSessionId = 0L
        userPaused = false
        suspendedByStop = false
        return latestIntent
    }

    /**
     * Clears tracking during `onDestroy` before `PlayerHost.destroy` and Compose dispose run.
     */
    fun onActivityDestroy(preserveIntent: Boolean = true): TvSessionPauseIntent? {
        if (!preserveIntent) {
            publishIntent(null)
        }
        activeHandle = 0L
        activeSessionId = 0L
        userPaused = false
        suspendedByStop = false
        return latestIntent
    }

    companion object {
        private val intentSequence = AtomicLong(0L)

        internal fun nextIntentSequence(): Long = intentSequence.incrementAndGet()

        internal fun advanceSequencePast(seen: Long) {
            if (seen <= 0L) return
            while (true) {
                val cur = intentSequence.get()
                if (cur >= seen) return
                if (intentSequence.compareAndSet(cur, seen)) return
            }
        }

        internal fun selectLatestIntent(
            first: TvSessionPauseIntent?,
            second: TvSessionPauseIntent?,
        ): TvSessionPauseIntent? = when {
            first == null -> second
            second == null -> first
            second.sequence >= first.sequence -> second
            else -> first
        }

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
