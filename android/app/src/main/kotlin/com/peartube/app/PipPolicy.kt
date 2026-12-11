package com.peartube.app

import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.math.abs
import kotlin.math.roundToInt

enum class VideoDisplayMode {
    Closed,
    Fullscreen,
    Mini,
    Pip,
    BackgroundAudio,
}

enum class MiniCorner {
    TopStart,
    TopEnd,
    BottomStart,
    BottomEnd,
}

enum class PipActionKind {
    Rewind,
    PlayPause,
    Forward,
    BackgroundAudio,
}

sealed interface PipModeTransition {
    data object Close : PipModeTransition
    data class SetMode(val mode: VideoDisplayMode) : PipModeTransition
    data class Stay(val mode: VideoDisplayMode) : PipModeTransition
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

/** Display rounded corners and camera holes apply only to fullscreen video, never floating mini or PiP boxes. */
internal fun shouldApplyScreenEdgesForMode(mode: VideoDisplayMode, inPip: Boolean): Boolean =
    !inPip && mode == VideoDisplayMode.Fullscreen

/** Skip PixelCopy letterbox readbacks while in system PiP, floating mini, or background audio. */
internal fun shouldSkipLetterboxSamplingForMode(mode: VideoDisplayMode, inPip: Boolean): Boolean =
    inPip || mode != VideoDisplayMode.Fullscreen

/** Report sourceRectHint for mini player only when settled (never mid-drag or mid-fling). */
internal fun shouldReportMiniSourceRect(
    mode: VideoDisplayMode,
    inSystemPip: Boolean,
    dragging: Boolean,
    animating: Boolean,
): Boolean = shouldReportPipSourceRect(mode, inSystemPip) && !dragging && !animating

/** Only visible in-app / PiP playing videos may auto-enter system PiP; background audio-only must never re-enter PiP. */
internal fun shouldAllowAutoPip(
    hasActiveVideo: Boolean,
    mode: VideoDisplayMode,
    isPlaying: Boolean,
): Boolean = hasActiveVideo && isPlaying && mode != VideoDisplayMode.Closed && mode != VideoDisplayMode.BackgroundAudio

/**
 * Selects System PiP RemoteActions within the device's [maxActions] budget
 * (`Activity.getMaxNumPictureInPictureActions()`).
 *
 * Pixel phones report `maxActions == 3` and silently drop a 4th action, so Play/Pause and
 * Background Audio are always kept within the 3-action slot.
 */
internal fun selectPipActionKinds(maxActions: Int): List<PipActionKind> = when {
    maxActions >= 4 -> listOf(
        PipActionKind.Rewind,
        PipActionKind.PlayPause,
        PipActionKind.Forward,
        PipActionKind.BackgroundAudio,
    )
    maxActions == 3 -> listOf(
        PipActionKind.Rewind,
        PipActionKind.PlayPause,
        PipActionKind.BackgroundAudio,
    )
    maxActions == 2 -> listOf(
        PipActionKind.PlayPause,
        PipActionKind.BackgroundAudio,
    )
    maxActions == 1 -> listOf(
        PipActionKind.PlayPause,
    )
    else -> emptyList()
}

/**
 * Resolves the next [VideoDisplayMode] when `Activity.onPictureInPictureModeChanged` fires.
 * Preserves [VideoDisplayMode.BackgroundAudio] when PiP exits via `moveTaskToBack(true)` after
 * the user taps Background Audio, while still closing regular PiP dismissals.
 */
internal fun resolveVideoModeOnPipChange(
    currentMode: VideoDisplayMode,
    hasActiveVideo: Boolean,
    inPip: Boolean,
    isDismissed: Boolean,
): PipModeTransition {
    if (inPip) {
        return if (hasActiveVideo) {
            PipModeTransition.SetMode(VideoDisplayMode.Pip)
        } else {
            PipModeTransition.Stay(currentMode)
        }
    }
    if (currentMode == VideoDisplayMode.BackgroundAudio) {
        return PipModeTransition.Stay(VideoDisplayMode.BackgroundAudio)
    }
    if (isDismissed) {
        return PipModeTransition.Close
    }
    return if (hasActiveVideo && currentMode == VideoDisplayMode.Pip) {
        PipModeTransition.SetMode(VideoDisplayMode.Fullscreen)
    } else {
        PipModeTransition.Stay(currentMode)
    }
}

/**
 * Transitions an active video session into background audio-only mode without pausing playback.
 * Invokes [onEnterBackgroundAudio] before UI/surface hide so the native player drains video packets cleanly.
 */
internal fun applyEnterBackgroundAudioTransition(
    hasActiveVideo: Boolean,
    videoModeFlow: MutableStateFlow<VideoDisplayMode>,
    onEnterBackgroundAudio: () -> Unit,
): Boolean {
    if (!hasActiveVideo) return false
    onEnterBackgroundAudio()
    videoModeFlow.value = VideoDisplayMode.BackgroundAudio
    return true
}

/**
 * Expands an active video session back to fullscreen, invoking [onExitBackgroundAudio] when
 * returning from [VideoDisplayMode.BackgroundAudio] so the video surface and audio-only drain reset cleanly.
 */
internal fun applyExpandVideoTransition(
    hasActiveVideo: Boolean,
    videoModeFlow: MutableStateFlow<VideoDisplayMode>,
    onExitBackgroundAudio: () -> Unit = {},
): Boolean {
    if (!hasActiveVideo) return false
    val wasBackground = videoModeFlow.value == VideoDisplayMode.BackgroundAudio
    videoModeFlow.value = VideoDisplayMode.Fullscreen
    if (wasBackground) {
        onExitBackgroundAudio()
    }
    return true
}

/** Closes video playback cleanly from any display mode, including [VideoDisplayMode.BackgroundAudio]. */
internal fun applyCloseVideoTransition(
    videoModeFlow: MutableStateFlow<VideoDisplayMode>,
    onClose: () -> Unit = {},
): Boolean {
    val wasOpen = videoModeFlow.value != VideoDisplayMode.Closed
    videoModeFlow.value = VideoDisplayMode.Closed
    onClose()
    return wasOpen
}

/**
 * Shows the compact in-app Background Audio bar whenever a video is actively playing in
 * [VideoDisplayMode.BackgroundAudio] outside system PiP and vault lock.
 */
internal fun shouldShowBackgroundAudioBar(
    hasActiveVideo: Boolean,
    mode: VideoDisplayMode,
    inSystemPip: Boolean = false,
    vaultLocked: Boolean = false,
): Boolean = hasActiveVideo && mode == VideoDisplayMode.BackgroundAudio && !inSystemPip && !vaultLocked

/** Preserves non-fullscreen display modes (BackgroundAudio, Mini, Pip) during automatic queue advance. */
internal fun shouldPreserveVideoModeOnQueueAdvance(currentMode: VideoDisplayMode): Boolean =
    currentMode == VideoDisplayMode.BackgroundAudio ||
        currentMode == VideoDisplayMode.Mini ||
        currentMode == VideoDisplayMode.Pip

/** Resolves the video display mode when opening a video item (explicit opens enter Fullscreen; preserved advances keep mode). */
internal fun resolveVideoModeOnOpen(
    currentMode: VideoDisplayMode,
    preserveMode: Boolean,
): VideoDisplayMode = if (!preserveMode || currentMode == VideoDisplayMode.Closed) {
    VideoDisplayMode.Fullscreen
} else {
    currentMode
}

/** Clamps a floating mini-player position inside the safe drag bounds. */
internal fun clampMiniPlayerPosition(
    x: Float,
    y: Float,
    minX: Float,
    maxX: Float,
    minY: Float,
    maxY: Float,
): Pair<Float, Float> {
    val loX = minOf(minX, maxX)
    val hiX = maxOf(minX, maxX)
    val loY = minOf(minY, maxY)
    val hiY = maxOf(minY, maxY)
    return x.coerceIn(loX, hiX) to y.coerceIn(loY, hiY)
}

/** Maps a snapped [MiniCorner] to its target (x, y) pixel offset inside safe bounds. */
internal fun miniCornerOffset(
    corner: MiniCorner,
    minX: Float,
    maxX: Float,
    minY: Float,
    maxY: Float,
): Pair<Float, Float> {
    val x = when (corner) {
        MiniCorner.TopStart, MiniCorner.BottomStart -> minX
        MiniCorner.TopEnd, MiniCorner.BottomEnd -> maxX
    }
    val y = when (corner) {
        MiniCorner.TopStart, MiniCorner.TopEnd -> minY
        MiniCorner.BottomStart, MiniCorner.BottomEnd -> maxY
    }
    return x to y
}

/** Projects drag release position and velocity to determine the destination snap corner. */
internal fun resolveMiniPlayerSnapCorner(
    posX: Float,
    posY: Float,
    velX: Float,
    velY: Float,
    minX: Float,
    maxX: Float,
    minY: Float,
    maxY: Float,
): MiniCorner {
    val midX = (minX + maxX) * 0.5f
    val midY = (minY + maxY) * 0.5f
    val projectedX = posX + velX * 0.24f
    val projectedY = posY + velY * 0.24f
    val goRight = if (abs(velX) > 450f) velX > 0f else projectedX >= midX
    val goBottom = if (abs(velY) > 450f) velY > 0f else projectedY >= midY
    return when {
        !goRight && !goBottom -> MiniCorner.TopStart
        goRight && !goBottom -> MiniCorner.TopEnd
        !goRight -> MiniCorner.BottomStart
        else -> MiniCorner.BottomEnd
    }
}
