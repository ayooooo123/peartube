package com.peartube.app.player

/**
 * Decides when the video layer needs one visible-region change so HDR video gets HDR brightness.
 *
 * SurfaceFlinger reports HDR layers to DisplayManager only after a visible-region change
 * (geometry, visibility, hierarchy, or alpha). A dataspace or HDR-metadata change on a layer that
 * is already on screen is a content change, so SurfaceFlinger keeps the last report. A video
 * layer whose first frames were not HDR-tagged then shows HDR frames at SDR brightness until some
 * other window (the volume panel, for example) changes the hierarchy.
 *
 * `presentedFrames` counts pictures when the decoder holds them, before they are rendered, and the
 * decoder holds one picture at a time. So when the count is [GAPS] frames past the sample that
 * first reported the HDR range, earlier pictures of that range have left the decoder for the
 * screen. The second refresh covers a picture that was discarded or not yet latched at the first.
 * Each refresh stays due until a shown layer takes it ([done]). UI thread only.
 */
internal class HdrLayerRefresh {
    private var range: String? = null
    private var since = 0L
    private var step = 0

    /** True while the last reported range is HDR. */
    val hdr: Boolean get() = range != null

    /** New views or a newly bound video Surface: their layer has had no refresh yet. */
    fun reset() {
        range = null
    }

    /** True while the video is HDR and enough frames have passed since its range was first reported for the next refresh. */
    fun due(dynamicRange: String?, presentedFrames: Long): Boolean {
        val hdr = dynamicRange?.takeUnless { it == SDR }
        if (hdr != range) {
            range = hdr
            since = presentedFrames
            step = 0
            return false
        }
        return hdr != null && step < GAPS.size && presentedFrames - since >= GAPS[step]
    }

    /** The due refresh took effect on a shown layer. */
    fun done() {
        step++
    }

    private companion object {
        /** The native player's summary for standard dynamic range video. */
        const val SDR = "SDR"

        /** Frames counted after the range was first reported, before each refresh. */
        val GAPS = longArrayOf(3, 60)
    }
}
