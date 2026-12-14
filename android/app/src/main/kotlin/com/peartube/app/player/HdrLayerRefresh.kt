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
 * One refresh per HDR range, after playback has moved past the sample that first reported it, so a
 * frame of that range is on the layer when SurfaceFlinger looks again. UI thread only.
 */
internal class HdrLayerRefresh {
    private var range: String? = null
    private var since = 0L
    private var refreshed = false

    /** New views or a newly bound video Surface: their layer has had no refresh yet. */
    fun reset() {
        range = null
    }

    /** Returns true once per HDR [dynamicRange], on the first sample after a frame of it was shown. */
    fun onSample(dynamicRange: String?, positionMs: Long): Boolean {
        val hdr = dynamicRange?.takeUnless { it == SDR }
        if (hdr != range) {
            range = hdr
            since = positionMs
            refreshed = false
            return false
        }
        if (hdr == null || refreshed || positionMs == since) return false
        refreshed = true
        return true
    }

    private companion object {
        /** The native player's summary for standard dynamic range video. */
        const val SDR = "SDR"
    }
}
