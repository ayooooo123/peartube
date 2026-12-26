package com.peartube.app.ui

import androidx.compose.animation.core.AnimationState
import androidx.compose.animation.core.animateTo
import androidx.compose.animation.core.spring
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.Modifier
import com.peartube.app.MiniCorner
import com.peartube.app.PixelRect
import com.peartube.app.VideoDisplayMode
import com.peartube.app.VideoMorph
import com.peartube.app.morphVideoRect
import com.peartube.app.videoMorphRest

/**
 * Where one video session's picture is between its mini player and its full page ([VideoMorph]).
 * Both pages report where their picture rests; while the fraction is between the two rests this
 * state places the one native surface itself, on every animation frame and every drag event, so
 * the surface never leaves the screen and never changes hands. UI thread only.
 */
@Stable
class VideoMorphState(initialMode: VideoDisplayMode) {
    private var raw by mutableFloatStateOf(videoMorphRest(initialMode))

    // Set once the session leaves both pages (system PiP, sound only): the fraction then says
    // nothing about the page it comes back to, which shows at rest at once.
    private var stale by mutableStateOf(false)

    /** A finger holds the picture: no animation runs until it lifts. */
    var dragging by mutableStateOf(false)
        private set

    /** The rest the fraction last headed for. */
    private var aim = raw
    private var releaseVelocity = 0f
    private var miniRect: PixelRect? = null
    private var fullRect: PixelRect? = null
    private var windowToRoot = Offset.Zero

    /** Moves the native surface over a box in window pixels. */
    var onPlace: ((PixelRect) -> Unit)? = null

    /** The corner the mini player last rested in, so the picture returns to where it came from. */
    var miniCorner = MiniCorner.BottomEnd

    /** 0 at the mini player's rest, 1 at the full page's. */
    fun fraction(mode: VideoDisplayMode): Float = if (stale) videoMorphRest(mode) else raw

    /** True while the picture is between the two pages: both are on screen and neither places it. */
    fun inFlight(mode: VideoDisplayMode): Boolean =
        (mode == VideoDisplayMode.Mini || mode == VideoDisplayMode.Fullscreen) && fraction(mode) != videoMorphRest(mode)

    val fullBox: PixelRect? get() = fullRect
    val miniBox: PixelRect? get() = miniRect

    /** The mini player's picture box in window pixels. True when the mini player places the surface itself. */
    fun reportMini(rect: PixelRect, windowMinusRoot: Offset): Boolean {
        windowToRoot = windowMinusRoot
        val resting = stale || raw == 0f
        // The picture leaves from the box it rested in: the mini player's later moves do not pull it back.
        val leaving = !resting && aim == 1f && raw < 1f
        if (!leaving && !rect.isEmpty) miniRect = rect
        if (!resting) place()
        return resting
    }

    /** The full page's picture box in window pixels. True when the full page places the surface itself. */
    fun reportFull(rect: PixelRect, windowMinusRoot: Offset): Boolean {
        windowToRoot = windowMinusRoot
        if (!rect.isEmpty) fullRect = rect
        val resting = stale || raw == 1f
        if (!resting) place()
        return resting
    }

    /** The picture's box now, in window pixels; null until a page has reported one. */
    fun rect(): PixelRect? {
        val mini = miniRect
        val full = fullRect
        return if (mini == null || full == null) full ?: mini else morphVideoRect(mini, full, raw)
    }

    /** The hole both pages leave for the picture in flight, in root pixels; null at rest. */
    fun cutout(mode: VideoDisplayMode, miniCornerRadiusPx: Float): MiniCutoutRect? {
        if (!inFlight(mode)) return null
        val box = rect() ?: return null
        return MiniCutoutRect(
            left = box.left - windowToRoot.x,
            top = box.top - windowToRoot.y,
            width = box.width.toFloat(),
            height = box.height.toFloat(),
            cornerRadiusPx = miniCornerRadiusPx * (1f - raw),
        )
    }

    fun beginDrag() {
        if (stale) return
        aim = 0f
        dragging = true
    }

    fun dragTo(fraction: Float) {
        if (dragging) move(fraction.coerceIn(0f, 1f))
    }

    /** The finger lifted at [velocity] fractions per second; [settle] takes the picture to rest from here. */
    fun endDrag(velocity: Float) {
        if (!dragging) return
        releaseVelocity = velocity.coerceIn(-VideoMorph.MAX_RELEASE_VELOCITY, VideoMorph.MAX_RELEASE_VELOCITY)
        dragging = false
    }

    /**
     * Takes the picture to [mode]'s rest. Run again on every change of mode or of [dragging]; the
     * caller cancels the last run, so a reversal starts from where the picture is.
     */
    suspend fun settle(mode: VideoDisplayMode, animated: Boolean) {
        if (mode != VideoDisplayMode.Mini && mode != VideoDisplayMode.Fullscreen) {
            stale = true
            return
        }
        val rest = videoMorphRest(mode)
        if (stale) {
            raw = rest
            aim = rest
            stale = false
            return
        }
        if (dragging) return
        aim = rest
        val velocity = releaseVelocity
        releaseVelocity = 0f
        if (raw == rest) return
        if (animated) {
            AnimationState(raw, velocity).animateTo(
                targetValue = rest,
                animationSpec = spring(VideoMorph.DAMPING_RATIO, VideoMorph.STIFFNESS, visibilityThreshold = 0.0005f),
            ) {
                // A fast release can carry the spring past the rest: the picture stops there.
                val between = value.coerceIn(0f, 1f)
                if (between == rest) cancelAnimation() else move(between)
            }
        }
        move(rest)
    }

    private fun move(fraction: Float) {
        raw = fraction
        place()
    }

    private fun place() {
        onPlace?.invoke(rect() ?: return)
    }
}

/** Takes every touch, so a page that is fading out neither acts on it nor lets it through. */
internal fun Modifier.swallowTouches(): Modifier = pointerInput(Unit) {
    awaitPointerEventScope {
        while (true) {
            awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
        }
    }
}
