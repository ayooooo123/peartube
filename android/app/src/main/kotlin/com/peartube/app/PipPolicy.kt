package com.peartube.app

import kotlin.math.roundToInt

enum class VideoDisplayMode {
    Closed,
    Fullscreen,
    Mini,
    Pip,
}

/** Integer pixel bounds independent of Android framework Rect so geometry stays JVM-testable. */
data class PixelRect(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    val width: Int get() = right - left
    val height: Int get() = bottom - top
    val isEmpty: Boolean get() = width <= 0 || height <= 0
}

/**
 * Fits a video frame of [aspectRatio] (`width / height`) centered inside a Slot rectangle.
 * Used as Android's `PictureInPictureParams.Builder.setSourceRectHint` so swipe-to-PiP animates
 * from the visible picture rather than full-screen portrait letterbox bars.
 */
internal fun fitVideoRectInSlot(
    slotLeft: Int,
    slotTop: Int,
    slotWidth: Int,
    slotHeight: Int,
    aspectRatio: Float,
): PixelRect {
    if (slotWidth <= 0 || slotHeight <= 0) {
        return PixelRect(slotLeft, slotTop, slotLeft, slotTop)
    }
    if (!aspectRatio.isFinite() || aspectRatio <= 0.1f) {
        return PixelRect(slotLeft, slotTop, slotLeft + slotWidth, slotTop + slotHeight)
    }
    val w = slotWidth.toFloat()
    val h = slotHeight.toFloat()
    val (picW, picH) = if (w > h * aspectRatio) {
        (h * aspectRatio) to h
    } else {
        w to (w / aspectRatio)
    }
    val clampedW = picW.roundToInt().coerceIn(1, slotWidth)
    val clampedH = picH.roundToInt().coerceIn(1, slotHeight)
    val left = slotLeft + ((slotWidth - clampedW) / 2)
    val top = slotTop + ((slotHeight - clampedH) / 2)
    return PixelRect(left, top, left + clampedW, top + clampedH)
}

/** Never mutate Activity requestedOrientation while entering or inside system PiP. */
internal fun shouldApplyOrientationPolicy(
    mode: VideoDisplayMode,
    inSystemPip: Boolean,
    vaultLocked: Boolean,
): Boolean = !inSystemPip && mode != VideoDisplayMode.Pip && (!vaultLocked || mode != VideoDisplayMode.Closed)

/** Never toggle system-bar immersive mode while entering or inside system PiP. */
internal fun shouldApplyImmersivePolicy(
    mode: VideoDisplayMode,
    inSystemPip: Boolean,
): Boolean = !inSystemPip && mode != VideoDisplayMode.Pip

/** Keeps FLAG_KEEP_SCREEN_ON continuous across Fullscreen <-> Pip without clear/re-add flicker. */
internal fun shouldKeepScreenOnForVideo(
    mode: VideoDisplayMode,
    vaultLocked: Boolean,
): Boolean = !vaultLocked && (mode == VideoDisplayMode.Fullscreen || mode == VideoDisplayMode.Pip)

/** Only report PictureInPictureParams sourceRectHint while in-app (never overwrite with PiP window bounds). */
internal fun shouldReportPipSourceRect(
    mode: VideoDisplayMode,
    inSystemPip: Boolean,
): Boolean = !inSystemPip && (mode == VideoDisplayMode.Fullscreen || mode == VideoDisplayMode.Mini)

/** Display rounded corners and camera holes belong to full-screen windows, not floating PiP boxes. */
internal fun shouldApplyScreenEdges(inPip: Boolean): Boolean = !inPip

/** Skip PixelCopy letterbox readbacks while in system PiP. */
internal fun shouldSkipLetterboxSampling(inPip: Boolean): Boolean = inPip

/** Only Android TV may request non-seamless display refresh-rate switches; phones stay seamless. */
internal fun shouldAllowNonSeamlessFrameRate(isTv: Boolean, inPip: Boolean): Boolean = isTv && !inPip
