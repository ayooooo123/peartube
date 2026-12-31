package com.peartube.app.player

internal val PlayerState.hasFirstFrame: Boolean
    get() = videoWidth != null && (!buffering || positionMs > 0L)

/** The player gave the video up and plays on without it. The Surface still holds the last picture. */
internal val PlayerState.lostVideo: Boolean
    get() = error != null && videoWidth == null

/** With the video lost and no sound nothing plays: the film stays at [playedMs], whatever the clock and the end say. */
internal fun PlayerState.orStoppedAt(playedMs: Long): PlayerState =
    if (lostVideo && audio == null) copy(positionMs = playedMs, ended = false) else this

/** Whether black hides the Surface: until the first picture, and after the last one of a lost video. */
internal fun PlayerState.coversVideo(error: String?): Boolean =
    !hasFirstFrame && (error == null || videoWidth == null)
