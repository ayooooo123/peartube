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
 * A refresh is due once a video frame was presented after the sample that first reported the HDR
 * range, so a frame of that range is on the layer when SurfaceFlinger looks again. It stays due
 * until one takes effect ([done]). UI thread only.
 */
internal class HdrLayerRefresh {
    private var range: String? = null
    private var since = 0L
    private var refreshed = false

    /** New views or a newly bound video Surface: their layer has had no refresh yet. */
    fun reset() {
        range = null
    }

    /** True while the video is HDR, a frame was presented since its range was first reported, and no refresh took effect. */
    fun due(dynamicRange: String?, presentedFrames: Long): Boolean {
        val hdr = dynamicRange?.takeUnless { it == SDR }
        if (hdr != range) {
            range = hdr
            since = presentedFrames
            refreshed = false
            return false
        }
        return hdr != null && !refreshed && presentedFrames != since
    }

    /** The refresh for the current range took effect on a shown layer. */
    fun done() {
        refreshed = true
    }

    private companion object {
        /** The native player's summary for standard dynamic range video. */
        const val SDR = "SDR"
    }
}
