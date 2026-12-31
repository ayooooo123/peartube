package com.peartube.app.player

internal val PlayerState.hasFirstFrame: Boolean
    get() = videoWidth != null && (!buffering || positionMs > 0L)

/** The player gave the video up and plays on without it. The Surface still holds the last picture. */
internal val PlayerState.lostVideo: Boolean
    get() = error != null && videoWidth == null

/** The end came from the error, not from the film: the video was lost and there was no sound to play on. */
internal val PlayerState.endedByError: Boolean get() = ended && lostVideo && audio == null

/** Whether black hides the Surface: until the first picture, and after the last one of a lost video. */
internal fun PlayerState.coversVideo(error: String?): Boolean =
    !hasFirstFrame && (error == null || videoWidth == null)
