package com.peartube.app

/** How the phone's cast remote colors a TV state: live playback, a wait the user should see, or a failure. */
enum class CastTone { Live, Waiting, Failed }

/** [line] is the remote bar's status line; [badge] is the short chip on the remote console. */
data class CastStateLabel(val line: String, val badge: String, val tone: CastTone)

/**
 * The remote's words for a PearTube TV cast, from the receiver's reported state (src/cast.js sets `status` to
 * idle, loading, playing, paused, buffering, ended, or error). A wait or a failure is named, never shown as playing.
 */
internal fun castStateLabel(state: CastPlaybackState, receiverName: String, reconnecting: Boolean): CastStateLabel =
    when {
        reconnecting -> CastStateLabel("Reconnecting to $receiverName…", "Reconnecting", CastTone.Waiting)
        !state.error.isNullOrBlank() || state.status == "error" ->
            CastStateLabel("Playback stopped on $receiverName", "Error", CastTone.Failed)
        state.status == "loading" -> CastStateLabel("Starting on $receiverName…", "Starting…", CastTone.Waiting)
        state.buffering || state.status == "buffering" ->
            CastStateLabel("Buffering on $receiverName…", "Buffering…", CastTone.Waiting)
        state.ended || state.status == "ended" -> CastStateLabel("Finished on $receiverName", "Finished", CastTone.Waiting)
        state.playing -> CastStateLabel("Casting to $receiverName", "P2P Direct", CastTone.Live)
        else -> CastStateLabel("Paused on $receiverName", "P2P Direct", CastTone.Live)
    }

/**
 * The badge on the LAN remote console when its TV also carries the P2P cast [session]: the cast's reported state,
 * so an ended or failed cast does not read "P2P Direct". Null when the console belongs to another TV.
 */
fun linkedCastBadge(session: CastSession?, sameTv: Boolean, reconnecting: Boolean): String? =
    session?.takeIf { sameTv }?.let { castStateLabel(it.state, it.receiverName, reconnecting).badge }

/** The status line of one PearTube TV row in the TVs sheet. */
data class CastRowStatus(val text: String, val tone: CastTone)

/**
 * A row shows what the TV reports: the LAN remote's media first (it carries the title), then the state of a cast
 * on this receiver, so an ended, buffering, or failed cast is never shown as playing.
 */
fun castReceiverRowStatus(
    current: Boolean,
    lanPreview: LanTvCastSession?,
    castState: CastPlaybackState?,
    reconnecting: Boolean,
    remoteConnected: Boolean,
    needsPairCode: Boolean,
): CastRowStatus = when {
    !current -> CastRowStatus("Needs an update", CastTone.Failed)
    lanPreview?.hasMedia == true && lanPreview.title.isNotBlank() ->
        lanTvPlayback(lanPreview).let { CastRowStatus("${it.text} · ${lanPreview.title}", it.tone) }
    castState != null -> castStateLabel(castState, "", reconnecting).let { label ->
        val text = when {
            label.tone != CastTone.Live -> label.badge
            castState.playing -> "Playing"
            else -> "Paused"
        }
        CastRowStatus(text, label.tone)
    }
    remoteConnected -> CastRowStatus("Remote connected", CastTone.Live)
    needsPairCode -> CastRowStatus("Needs pair code", CastTone.Waiting)
    else -> CastRowStatus("Ready", CastTone.Live)
}

/**
 * A LAN TV's own playback report, in the TV's order (TvRemoteServer): an error or a wait comes before playing,
 * because the TV keeps playing=true while it buffers.
 */
private enum class LanPlayback(val word: String, val tone: CastTone) {
    Error("Error", CastTone.Failed),
    Starting("Starting…", CastTone.Waiting),
    Buffering("Buffering…", CastTone.Waiting),
    Playing("Playing", CastTone.Live),
    Paused("Paused", CastTone.Live),
}

private fun lanPlayback(session: LanTvCastSession): LanPlayback = when {
    !session.error.isNullOrBlank() || session.status == "error" -> LanPlayback.Error
    session.status == "loading" -> LanPlayback.Starting
    session.buffering || session.status == "buffering" -> LanPlayback.Buffering
    session.playing -> LanPlayback.Playing
    else -> LanPlayback.Paused
}

private fun lanTvPlayback(session: LanTvCastSession): CastRowStatus =
    lanPlayback(session).let { CastRowStatus(it.word, it.tone) }

/** The LAN TV remote bar's status line. */
fun lanTvBarStatus(session: LanTvCastSession, unreachable: Boolean): CastRowStatus {
    val tv = session.device.name
    if (unreachable) return CastRowStatus("Can't reach $tv · Retrying…", CastTone.Failed)
    if (!session.hasMedia) return CastRowStatus("TV Remote connected · ${session.device.platformLabel}", CastTone.Live)
    val playback = lanPlayback(session)
    val text = when (playback) {
        LanPlayback.Error -> "Playback stopped on $tv · Tap for Remote"
        LanPlayback.Starting -> "Starting on $tv…"
        LanPlayback.Buffering -> "Buffering on $tv…"
        LanPlayback.Playing -> "Playing on $tv · Tap for Remote"
        LanPlayback.Paused -> "Paused on $tv · Tap for Remote"
    }
    return CastRowStatus(text, playback.tone)
}

/**
 * A seek the TV has not reported yet. Status polls arrive every 2-3 s, so without a hold the scrubber jumps back
 * to the old position after a seek, and a second skip starts from that old position.
 */
internal data class CastSeekHold(val targetMs: Long, val startedMs: Long) {
    /** True once the TV reports a position at the target (plus the playback since the seek), or the hold expired. */
    fun settled(reportedMs: Long, nowMs: Long): Boolean {
        val elapsed = (nowMs - startedMs).coerceAtLeast(0L)
        if (elapsed >= HOLD_MS) return true
        return reportedMs in (targetMs - SETTLE_MS)..(targetMs + SETTLE_MS + elapsed)
    }

    companion object {
        const val HOLD_MS = 5_000L
        const val SETTLE_MS = 1_500L
    }
}

/**
 * Whether the connected LAN TV answers status reads. Only reads of [deviceId] count, so a late result from a
 * TV the user left changes nothing, and any successful read clears the misses. Connect to a TV with a new value.
 */
data class LanTvReach(val deviceId: String? = null, val misses: Int = 0) {
    val unreachable: Boolean get() = misses >= MISSES_UNTIL_UNREACHABLE

    fun read(id: String, ok: Boolean): LanTvReach = when {
        id != deviceId -> this
        ok -> copy(misses = 0)
        else -> copy(misses = misses + 1)
    }

    companion object {
        const val MISSES_UNTIL_UNREACHABLE = 2
    }
}

/**
 * A LAN TV state read replaces the remote's session only while that TV is still the connected one, so a slow
 * answer from a TV the user left (or disconnected) never replaces the current session.
 */
fun lanTvSessionAfterRead(current: LanTvCastSession?, read: LanTvCastSession): LanTvCastSession? =
    if (current?.device?.id == read.device.id) read else current

/** Where a skip of [deltaMs] from the position the remote shows lands, kept inside the media. */
internal fun castSkipTarget(shownMs: Long, deltaMs: Long, durationMs: Long): Long {
    val target = (shownMs + deltaMs).coerceAtLeast(0L)
    return if (durationMs > 0L) target.coerceAtMost(durationMs) else target
}
