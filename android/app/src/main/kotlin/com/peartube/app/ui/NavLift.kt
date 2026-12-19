package com.peartube.app.ui

import androidx.compose.ui.unit.LayoutDirection
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.min

/** The bottom bar's thumb slide in pure numbers, so it is tested without Compose. Positions are pixels. */
internal object NavLift {
    /**
     * A pointer's [x] (pixels from the left, as touches arrive) measured from the start edge of a box [width] wide,
     * the edge that Compose lays rows and offsets out from: the right edge in a right-to-left layout. Every hit test
     * and room pick in the bar goes through this. With [width] 0 it turns a left-to-right distance into a
     * start-to-end one.
     */
    fun startX(x: Float, width: Float, direction: LayoutDirection): Float =
        if (direction == LayoutDirection.Rtl) width - x else x

    /** The room under [x] on a track of [trackWidth] split into [rooms] equal slots; outside the track, the end room. */
    fun roomAt(x: Float, trackWidth: Float, rooms: Int): Int {
        if (trackWidth <= 0f) return 0
        return floor(x / (trackWidth / rooms)).toInt().coerceIn(0, rooms - 1)
    }

    /** Before the slide passes [thresholdPx] the press is still a tap. */
    fun passedThreshold(travelled: Float, thresholdPx: Float): Boolean = abs(travelled) > thresholdPx

    /**
     * Left edge of the lens on the track for a thumb at [thumbX]: centered under the thumb, 1:1. Past either end it
     * moves a third as far as the thumb, never more than [stretchPx] (a rubber band).
     */
    fun lensLeft(thumbX: Float, trackWidth: Float, rooms: Int, stretchPx: Float): Float {
        val width = trackWidth / rooms
        val left = thumbX - width / 2f
        val max = trackWidth - width
        return when {
            left < 0f -> -min(stretchPx, -left / 3f)
            left > max -> max + min(stretchPx, (left - max) / 3f)
            else -> left
        }
    }
}

/**
 * One thumb slide across the rooms: [start] at the press, [move] to each new thumb x, [end] at the lift.
 * x is measured from the bar's start edge ([NavLift.startX]); [trackInsetPx] is the bar's padding around the room track.
 */
internal class LiftDrag(
    private val thresholdPx: Float,
    private val trackInsetPx: Float,
    private val stretchPx: Float,
    private val rooms: Int,
) {
    /** The room under the thumb once the slide passed the threshold, else null. */
    var room: Int? = null
        private set

    /** The lens's left edge on the track while sliding, else null. */
    var lensLeft: Float? = null
        private set

    private var active = false
    private var startX = 0f

    /** [accepted] is false when the press starts outside the part of the bar that slides. */
    fun start(x: Float, accepted: Boolean) {
        reset()
        active = accepted
        startX = x
    }

    /**
     * Moves the thumb to [x] on a bar [barWidth] wide. True when the thumb enters a new room: one haptic tick.
     * Once past the threshold the slide stays a slide, even back over the press point.
     */
    fun move(x: Float, barWidth: Float): Boolean {
        if (!active) return false
        if (room == null && !NavLift.passedThreshold(x - startX, thresholdPx)) return false
        val track = barWidth - trackInsetPx * 2f
        val onTrack = x - trackInsetPx
        lensLeft = NavLift.lensLeft(onTrack, track, rooms, stretchPx)
        val next = NavLift.roomAt(onTrack, track, rooms)
        val entered = next != room
        room = next
        return entered
    }

    /** The lift: the room to open, or null when the press never became a slide. */
    fun end(): Int? {
        val pick = room
        reset()
        return pick
    }

    fun cancel() = reset()

    private fun reset() {
        active = false
        startX = 0f
        room = null
        lensLeft = null
    }
}
