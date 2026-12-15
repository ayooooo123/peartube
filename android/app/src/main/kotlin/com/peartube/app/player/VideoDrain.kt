package com.peartube.app.player

/**
 * Decides when the native player decodes audio only. The video Surface decides, not the
 * player's view visibility: Android destroys a SurfaceView's Surface only when its window stops
 * or the SurfaceView itself is hidden. Hiding the player's parent view keeps the Surface bound,
 * so no surfaceCreated follows when the view is shown again, and nothing else ends the
 * audio-only drain. UI thread only.
 */
internal class VideoDrain {
    /** True while the native player decodes audio only. */
    var audioOnly = false
        private set
    private var surfaceBound = false

    // Hidden for Background Audio: a Surface bound behind the hidden player keeps the drain.
    private var hidden = false

    /** Each call returns true when [audioOnly] changed. */
    fun set(enabled: Boolean): Boolean {
        if (audioOnly == enabled) return false
        audioOnly = enabled
        return true
    }

    /** New or closed views: no video Surface of theirs is bound yet. */
    fun reset(hidden: Boolean, audioOnly: Boolean): Boolean {
        surfaceBound = false
        this.hidden = hidden
        return set(hidden || audioOnly)
    }

    fun surfaceBound(): Boolean {
        surfaceBound = true
        return !hidden && set(false)
    }

    fun surfaceLost(): Boolean {
        surfaceBound = false
        return set(true)
    }

    fun hide(): Boolean {
        hidden = true
        return set(true)
    }

    /** A Surface that stayed bound while hidden shows frames again; a lost one waits for its rebind. */
    fun reveal(): Boolean {
        hidden = false
        return surfaceBound && set(false)
    }
}
