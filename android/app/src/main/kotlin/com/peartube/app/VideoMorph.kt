package com.peartube.app

import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * The motion between the floating mini player and the full video page. One fraction drives it:
 * 0 is the mini player at rest, 1 is the full page at rest. The picture's box moves between the
 * two rests; each page's controls fade at its own end of the travel.
 */
internal object VideoMorph {
    /** A critically damped spring: about 350 ms to rest, and never past either end. */
    const val STIFFNESS = 380f
    const val DAMPING_RATIO = 1f

    /** A release at or past this share of the travel makes the player small. */
    const val COLLAPSE_PROGRESS = 0.35f

    /** A release at least this fast decides by its direction instead of its distance. */
    const val FLING_DP_PER_SEC = 850f

    /** A downward fling counts only after this much drag, so a tap that slips does not make the player small. */
    const val MIN_FLING_DRAG_DP = 24f

    /** The shortest travel a full drag covers, when the two rests are close together. */
    const val MIN_TRAVEL_DP = 160f

    /** The spring takes at most this release speed, in fractions per second. */
    const val MAX_RELEASE_VELOCITY = 8f

    /** The mini player's controls are gone by this fraction. */
    const val MINI_CHROME_END = 0.2f

    /** The page behind the full player is covered by this fraction. */
    const val BACKDROP_END = 0.7f

    /** The full page's controls and details start to show at this fraction. */
    const val FULL_CHROME_START = 0.55f
}

/** The fraction a mode rests at: 0 for the mini player, 1 for every other mode. */
internal fun videoMorphRest(mode: VideoDisplayMode): Float = if (mode == VideoDisplayMode.Mini) 0f else 1f

/** The picture's box at [fraction] of the way from [mini] to [full]. Each end returns its own box exactly. */
internal fun morphVideoRect(mini: PixelRect, full: PixelRect, fraction: Float): PixelRect = when {
    fraction <= 0f -> mini
    fraction >= 1f -> full
    else -> PixelRect(
        left = lerpPx(mini.left, full.left, fraction),
        top = lerpPx(mini.top, full.top, fraction),
        right = lerpPx(mini.right, full.right, fraction),
        bottom = lerpPx(mini.bottom, full.bottom, fraction),
    )
}

private fun lerpPx(from: Int, to: Int, fraction: Float): Int = (from + (to - from) * fraction).roundToInt()

/** The mini player's controls, shadow and edge: opaque at rest, gone early in the travel. */
internal fun morphMiniChromeAlpha(fraction: Float): Float =
    (1f - fraction / VideoMorph.MINI_CHROME_END).coerceIn(0f, 1f)

/** The cover over the page behind the full player. */
internal fun morphBackdropAlpha(fraction: Float): Float =
    (fraction / VideoMorph.BACKDROP_END).coerceIn(0f, 1f)

/** The full page's controls and details: they show late in the travel, over the covered page. */
internal fun morphFullChromeAlpha(fraction: Float): Float =
    ((fraction - VideoMorph.FULL_CHROME_START) / (1f - VideoMorph.FULL_CHROME_START)).coerceIn(0f, 1f)

/**
 * How far a finger travels to take the picture from the full page to the mini player: the distance
 * between the two boxes' centres, so the picture stays under the finger. [fallbackPx] serves until
 * both boxes are known.
 */
internal fun morphDragTravelPx(mini: PixelRect?, full: PixelRect?, minTravelPx: Float, fallbackPx: Float): Float {
    if (mini == null || full == null || mini.isEmpty || full.isEmpty) return maxOf(fallbackPx, minTravelPx)
    val centres = abs((mini.top + mini.bottom) / 2f - (full.top + full.bottom) / 2f)
    return maxOf(centres, minTravelPx)
}

/**
 * Where a drag down on the full page settles when the finger lifts. A fast release decides by its
 * direction: down makes the player small once [minFlingDragPx] is covered, up keeps the full page.
 * A slow release decides by distance.
 */
internal fun shouldCollapseOnRelease(
    dragPx: Float,
    travelPx: Float,
    velocityYPxPerSec: Float,
    flingVelocityPxPerSec: Float,
    minFlingDragPx: Float,
): Boolean {
    if (dragPx <= 0f || travelPx <= 0f) return false
    if (velocityYPxPerSec <= -flingVelocityPxPerSec) return false
    if (velocityYPxPerSec >= flingVelocityPxPerSec) return dragPx >= minFlingDragPx
    return dragPx / travelPx >= VideoMorph.COLLAPSE_PROGRESS
}
